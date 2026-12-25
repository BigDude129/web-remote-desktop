import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { fixture, testPassword } from './helpers.js';

if (process.platform !== 'win32')
  throw new Error('The native smoke test requires an unlocked Windows desktop.');
const dotnet = process.env.DOTNET_EXECUTABLE ?? 'dotnet';
const runtime = await fixture();
const child = spawn(
  dotnet,
  [
    resolve(
      'agent/DeskLink.Agent.Integration/bin/Release/net10.0-windows/DeskLink.Agent.Integration.dll',
    ),
  ],
  { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
);
const exited = once(child, 'exit');
let logs = '';
child.stdout.on('data', (data: Buffer) => {
  logs += data.toString();
});
child.stderr.on('data', () => {});
try {
  child.stdin.write(
    JSON.stringify({
      origin: runtime.config.origin,
      username: runtime.user.username,
      password: testPassword,
    }) + '\n',
  );
  const deadline = Date.now() + 10_000;
  while (!logs.includes('ONLINE')) {
    if (Date.now() > deadline || child.exitCode !== null)
      throw new Error('Native agent did not come online.');
    await new Promise((done) => setTimeout(done, 100));
  }
  const login = await runtime.login();
  const { devices } = await (await runtime.request('/devices', { headers: login.headers })).json();
  assert.equal(devices.length, 1);
  assert.equal(devices[0].online, true);
  const { session } = await (
    await runtime.request('/sessions', {
      method: 'POST',
      headers: login.headers,
      body: JSON.stringify({ deviceId: devices[0].id }),
    })
  ).json();
  const viewer = runtime.viewerSocket(session.id, login.cookie);
  assert.equal((await viewer.json()).type, 'ready');
  const frame = await viewer.next(true);
  assert.equal(frame[0], 0xff);
  assert.equal(frame[1], 0xd8);
  // No screenshot is saved and no pointer/key input touches the user's desktop.
  viewer.send({ kind: 'release' });
  await runtime.request(`/sessions/${session.id}`, { method: 'DELETE', headers: login.headers });
  // A second session verifies stop/start does not abort the agent control socket.
  const { session: second } = await (
    await runtime.request('/sessions', {
      method: 'POST',
      headers: login.headers,
      body: JSON.stringify({ deviceId: devices[0].id }),
    })
  ).json();
  const secondViewer = runtime.viewerSocket(second.id, login.cookie);
  assert.equal((await secondViewer.json()).type, 'ready');
  await secondViewer.next(true);
  // A small window that changes on every refresh, received through the real agent and relay.
  child.stdin.write('ANIMATE\n');
  let acknowledging = false;
  let previous: Buffer = Buffer.alloc(0);
  let received = { frames: 0, pictures: 0, bytes: 0 };
  secondViewer.ws.on('message', (data: Buffer, binary) => {
    if (!binary) acknowledging ||= JSON.parse(data.toString()).type === 'rate';
    else if (acknowledging) {
      secondViewer.send({ kind: 'ack' });
      received.pictures++;
      received.bytes += data.length;
      // The last picture sent again is traffic, but not a frame.
      if (data.equals(previous)) return;
      previous = data;
      received.frames++;
    }
  });
  const measure = async (fps: number, seconds: number) => {
    secondViewer.send({ kind: 'rate', fps });
    await new Promise((done) => setTimeout(done, 1500));
    received = { frames: 0, pictures: 0, bytes: 0 };
    const start = performance.now();
    await new Promise((done) => setTimeout(done, seconds * 1000));
    const elapsed = (performance.now() - start) / 1000;
    const rate = received.frames / elapsed;
    console.log(
      `Selected ${fps} FPS: received ${rate.toFixed(1)} FPS, ${((received.bytes * 8) / elapsed / 1e6).toFixed(1)} Mbps, ${(received.bytes / received.pictures / 1000).toFixed(0)} KB per frame.`,
    );
    return rate;
  };
  // Where Desktop Duplication is unavailable the agent captures through GDI and stays at 15.
  const duplicating = logs.includes('DUPLICATION');
  if (!duplicating) console.log('Desktop Duplication is unavailable: measuring the GDI fallback.');
  const [least, most] = duplicating ? [30, 63] : [8, 17];
  const fastest = await measure(60, 4);
  assert.ok(fastest > least && fastest < most, `Expected ${least} to ${most} FPS on this PC.`);
  const slowest = await measure(5, 3);
  assert.ok(slowest > 3 && slowest < 7, 'The default rate must hold.');
  // A transport close and server maintenance must preserve authorization and reconnect.
  for (const failure of ['close', 'abort', 'server_shutdown'] as const) {
    const peer = runtime.hub.agents.get(devices[0].id)!;
    const before = logs.split('ONLINE').length;
    if (failure === 'close') peer.ws.close(1001, 'test_transport_restart');
    else if (failure === 'abort') peer.ws.terminate();
    else runtime.hub.disconnectAgent(devices[0].id, 'server_shutdown');
    const reconnectDeadline = Date.now() + 10_000;
    while (
      !runtime.hub.agents.has(devices[0].id) ||
      runtime.hub.agents.get(devices[0].id) === peer ||
      logs.split('ONLINE').length <= before
    ) {
      if (Date.now() > reconnectDeadline || child.exitCode !== null)
        throw new Error(`Native agent did not reconnect after ${failure}.`);
      await new Promise((done) => setTimeout(done, 50));
    }
    const response = await runtime.request('/sessions', {
      method: 'POST',
      headers: login.headers,
      body: JSON.stringify({ deviceId: devices[0].id }),
    });
    assert.equal(response.status, 201);
    const { session: recovered } = await response.json();
    const recoveredViewer = runtime.viewerSocket(recovered.id, login.cookie);
    assert.equal((await recoveredViewer.json()).type, 'ready');
    await recoveredViewer.next(true);
    await runtime.request(`/sessions/${recovered.id}`, {
      method: 'DELETE',
      headers: login.headers,
    });
  }
  const signedOutBefore = logs.split('SIGNED_OUT').length;
  await runtime.request(`/devices/${devices[0].id}/revoke`, {
    method: 'POST',
    headers: login.headers,
  });
  const revokeDeadline = Date.now() + 5000;
  while (logs.split('SIGNED_OUT').length <= signedOutBefore) {
    if (Date.now() > revokeDeadline)
      throw new Error('Revocation did not sign the native agent out.');
    await new Promise((done) => setTimeout(done, 50));
  }
  child.stdin.write('STOP\n');
  const [code] = await exited;
  assert.equal(code, 0);
  assert.equal(runtime.hub.agents.size, 0);
  assert.equal(runtime.store.session(second.id)?.state, 'ended');
  console.log(
    'PASS: real Windows agent JPEG relay, session restart, clean/abrupt transport reconnect, server shutdown recovery and explicit revocation. Frames stayed in memory; no OS input injected.',
  );
} finally {
  if (child.exitCode === null) child.kill();
  await runtime.close();
}
