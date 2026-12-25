import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { FrameFlow } from '../server/flow.js';
import { fixture } from './helpers.js';

const jpeg = (id: number) => Buffer.from([0xff, 0xd8, id >> 8, id & 0xff, 0xff, 0xd9]);
const jpegId = (frame: Buffer) => frame.readUInt16BE(2);

async function connect(t: TestContext) {
  const f = await fixture();
  t.after(() => f.close());
  const login = await f.login();
  const { token, deviceId } = await f.agentLogin();
  const agent = f.agentSocket(token);
  await agent.json();
  const { session } = await (
    await f.request('/sessions', {
      method: 'POST',
      headers: login.headers,
      body: JSON.stringify({ deviceId }),
    })
  ).json();
  const viewer = f.viewerSocket(session.id, login.cookie);
  await agent.json();
  agent.send({ type: 'ready', sessionId: session.id, inputRecovery: true });
  assert.deepEqual(await viewer.json(), { type: 'ready' });
  const id = session.id as string;
  // Messages keep their order, so once this arrives every earlier frame has been relayed or not.
  const warn = async () => {
    f.hub.viewers.get(id)!.inputBlocked = false;
    const warning = { code: 'input_failed', operation: 'key', nativeError: 0 };
    agent.send({ type: 'warning', sessionId: id, ...warning });
    assert.equal((await viewer.json()).type, 'warning');
  };
  // The next frame opens a new rate-limit window, which keeps a burst inside one second.
  const startSecond = () => (f.hub.agents.get(deviceId)!.frameWindow = 0);
  const selectRate = async (fps: number) => {
    viewer.send({ kind: 'rate', fps });
    assert.deepEqual(await viewer.json(), { type: 'rate', fps });
    assert.deepEqual(await agent.json(), { type: 'rate', sessionId: id, fps });
  };
  return { f, agent, viewer, id, warn, startSecond, selectRate };
}

test('60 frames per second are relayed after the viewer selects them, 15 at most before', async (t) => {
  const { agent, viewer, warn, startSecond, selectRate } = await connect(t);
  startSecond();
  for (let i = 0; i < 40; i++) agent.ws.send(jpeg(i));
  await warn();
  assert.equal(viewer.messages.filter((message) => message.binary).length, 15);
  viewer.messages.length = 0;
  // The agent hears about the rate in its own message, never as input that older ones reject.
  await selectRate(60);
  startSecond();
  for (let i = 0; i < 60; i++) {
    agent.ws.send(jpeg(i));
    assert.equal(jpegId(await viewer.next(true)), i);
    viewer.send({ kind: 'ack' });
  }
});

test('a viewer that falls behind gets the newest frame next, not the backlog', async (t) => {
  const { agent, viewer, warn, startSecond, selectRate } = await connect(t);
  await selectRate(60);
  startSecond();
  for (let i = 1; i <= 9; i++) agent.ws.send(jpeg(i));
  await warn();
  const relayed = viewer.messages.filter((message) => message.binary);
  assert.deepEqual(
    relayed.map((message) => jpegId(message.data)),
    [1],
  );
  viewer.messages.length = 0;
  viewer.send({ kind: 'ack' });
  assert.equal(jpegId(await viewer.next(true)), 9);
});

test('a viewer that answers without reading cannot fill the memory of the relay', async (t) => {
  const { f, agent, viewer, id, warn, startSecond, selectRate } = await connect(t);
  await selectRate(60);
  startSecond();
  const socket = f.hub.viewers.get(id)!.ws;
  Object.defineProperty(socket, 'bufferedAmount', { configurable: true, get: () => 2 ** 21 });
  for (let i = 1; i <= 9; i++) agent.ws.send(jpeg(i));
  await warn();
  assert.equal(viewer.messages.filter((message) => message.binary).length, 0);
  Object.defineProperty(socket, 'bufferedAmount', { configurable: true, get: () => 0 });
  agent.ws.send(jpeg(10));
  assert.equal(jpegId(await viewer.next(true)), 10);
});

test('acknowledged frames do not use up the input limit, unsolicited answers do', async (t) => {
  const { f, agent, viewer, id, startSecond, selectRate } = await connect(t);
  await selectRate(60);
  startSecond();
  for (let i = 0; i < 70; i++) {
    agent.ws.send(jpeg(i));
    await viewer.next(true);
    viewer.send({ kind: 'ack' });
  }
  for (let i = 0; i < 200; i++) viewer.send({ kind: 'move', x: 0.5, y: 0.5 });
  viewer.send({ kind: 'text', text: 'end' });
  let last;
  do last = await agent.json();
  while (last.input?.kind === 'move');
  assert.equal(last.input.text, 'end');
  assert.equal(f.store.session(id)?.state, 'active');
  for (let i = 0; i < 500; i++) viewer.send({ kind: 'ack' });
  assert.equal((await agent.json()).reason, 'invalid_input');
});

test('an answer at the input limit does not end the session', async (t) => {
  const { f, agent, viewer, id, startSecond, selectRate } = await connect(t);
  await selectRate(60);
  const peer = f.hub.viewers.get(id)!;
  const unanswered = () => (Reflect.get(peer.flow!, 'sent') as unknown[]).length;
  startSecond();
  for (let i = 1; i <= 40; i++) {
    agent.ws.send(jpeg(i));
    await viewer.next(true);
    // As if the user had just sent as much input as one second allows.
    if (i === 40) Object.assign(peer, { window: Date.now(), inputs: 240 });
    viewer.send({ kind: 'ack' });
  }
  for (let i = 0; i < 200 && unanswered(); i++) await new Promise((done) => setTimeout(done, 5));
  assert.equal(unanswered(), 0);
  assert.equal(f.store.session(id)?.state, 'active');
});

test('each second relays as many frames as the highest rate selected during it', async (t) => {
  const { agent, viewer, warn, startSecond, selectRate } = await connect(t);
  const relay = async (count: number) => {
    for (let i = 0; i < count; i++) {
      agent.ws.send(jpeg(i));
      assert.equal(jpegId(await viewer.next(true)), i);
      viewer.send({ kind: 'ack' });
    }
  };
  await selectRate(5);
  startSecond();
  await relay(1);
  // A page that is hidden at once is back at 5 before any of the faster frames arrive.
  await selectRate(60);
  await selectRate(5);
  await relay(40);
  startSecond();
  await relay(15);
  agent.ws.send(jpeg(99));
  await warn();
  assert.equal(viewer.messages.filter((message) => message.binary).length, 0);
});

test('a rate is not queued for an agent that stopped reading', async (t) => {
  const { f, agent, viewer } = await connect(t);
  const [peer] = f.hub.agents.values();
  Object.defineProperty(peer.ws, 'bufferedAmount', { get: () => 300_000 });
  viewer.send({ kind: 'rate', fps: 30 });
  assert.deepEqual(await viewer.json(), { type: 'rate', fps: 30 });
  assert.equal((await viewer.json()).reason, 'agent_slow');
  assert.equal((await agent.json()).type, 'stop');
});

test('the rate can change while input is paused and only offers supported values', async (t) => {
  const { agent, viewer, warn, selectRate } = await connect(t);
  await warn();
  await selectRate(30);
  await selectRate(5);
  viewer.send({ kind: 'rate', fps: 120 });
  assert.equal((await agent.json()).reason, 'invalid_input');
});

test('a sudden delay cuts the frames under way once and in proportion', () => {
  const flow = new FrameFlow(() => {});
  const window = () => Reflect.get(flow, 'window') as number;
  const send = (count: number, now: number) => {
    for (let i = 0; i < count; i++) flow.push(jpeg(i), now);
  };
  // The route takes 100 ms and has room for more and more frames.
  let now = 0;
  while (window() < 16) {
    send(window(), now);
    now += 100;
    while (flow.acknowledge(now));
  }
  send(16, now);
  flow.acknowledge(now + 100);
  assert.equal(window(), 17);
  // An interruption: the next answer takes 425 ms.
  flow.acknowledge(now + 425);
  assert.equal(window(), 4);
  // The others were sent before the cut and do not count against it.
  while (flow.acknowledge(now + 430));
  assert.equal(window(), 4);
  send(4, now + 500);
  flow.acknowledge(now + 600);
  assert.equal(window(), 5);
});

interface Link {
  mbps: number;
  oneWay: number;
  jitter: number;
  kilobytes: number;
}

// Plays 60 frames per second in virtual time over a link with limited bandwidth, latency and
// jitter to a viewer that draws and acknowledges like web/Viewer.tsx. The link can change after
// 12 seconds; the result covers the last ten.
function play(before: Link, after = before) {
  const seconds = after === before ? 12 : 36;
  const events: { at: number; run: (now: number) => void }[] = [];
  const later = (at: number, run: (now: number) => void) => {
    let index = events.length;
    while (index > 0 && events[index - 1].at > at) index--;
    events.splice(index, 0, { at, run });
  };
  let seed = 7;
  const link = () => (now < 12_000 ? before : after);
  const delay = () =>
    link().oneWay + (((seed = (seed * 16807) % 2147483647) % 1000) / 1000) * link().jitter;
  const shown: { frame: number; at: number }[] = [];
  let now = 0;
  let linkFree = 0;
  let lastArrival = 0;
  let lastAnswer = 0;
  let drawing = false;
  let unanswered = 0;
  let waiting: number | undefined;
  const flow = new FrameFlow((frame) => {
    linkFree = Math.max(now, linkFree) + (link().kilobytes * 8) / link().mbps;
    lastArrival = Math.max(lastArrival, linkFree + delay());
    later(lastArrival, () => {
      unanswered++;
      waiting = jpegId(frame);
      if (!drawing) draw();
    });
  });
  const draw = () => {
    const frame = waiting!;
    const answers = unanswered;
    waiting = undefined;
    unanswered = 0;
    drawing = true;
    later(now + 8, () => {
      shown.push({ frame, at: now });
      lastAnswer = Math.max(lastAnswer, now + delay());
      later(lastAnswer, () => {
        for (let i = 0; i < answers; i++) flow.acknowledge(now);
      });
      drawing = false;
      if (waiting !== undefined) draw();
    });
  };
  const frames = seconds * 60;
  for (let i = 0; i < frames; i++) later((i * 1000) / 60, () => flow.push(jpeg(i), now));
  while (events.length) {
    const event = events.shift()!;
    now = event.at;
    event.run(now);
  }
  const steady = shown.filter(
    (item) => item.at > (seconds - 10) * 1000 && item.at <= seconds * 1000,
  );
  const lag = steady.map((item) => item.at - (item.frame * 1000) / 60).sort((a, b) => a - b);
  return {
    fps: steady.length / 10,
    lag: lag[Math.floor(lag.length * 0.95)],
    complete: shown.at(-1)!.frame === frames - 1,
  };
}

test('60 FPS stays smooth on fast links and current on slow ones', () => {
  const fast = { mbps: 900, oneWay: 1, jitter: 0, kilobytes: 75 };
  const lte = { mbps: 20, oneWay: 30, jitter: 25, kilobytes: 75 };
  const expect = (name: string, result: ReturnType<typeof play>, fps: number, lag: number) => {
    assert.ok(result.fps >= fps, `${name}: ${result.fps} FPS`);
    assert.ok(result.lag <= lag, `${name}: ${result.lag} ms behind`);
    assert.ok(result.complete, `${name}: the last frame must be shown`);
  };
  expect('LAN', play(fast), 58, 30);
  expect('long route', play({ ...fast, mbps: 100, oneWay: 125, jitter: 10 }), 55, 200);
  expect('LTE', play(lte), 25, 250);
  expect('weak LTE', play({ ...lte, mbps: 5, oneWay: 40, jitter: 30 }), 6, 500);
  // The rate recovers when the route gets longer or the pictures get bigger during a session.
  const steady = { mbps: 50, oneWay: 10, jitter: 5, kilobytes: 75 };
  expect('longer route', play(steady, { ...steady, oneWay: 110 }), 55, 200);
  expect('bigger pictures', play({ ...lte, kilobytes: 20 }, { ...lte, kilobytes: 210 }), 9, 400);
  expect('weaker signal', play(steady, { ...steady, mbps: 5, oneWay: 30 }), 6, 400);
  // Many frames are under way on a long route. When it slows down they must not stay in the queue.
  const far = { mbps: 100, oneWay: 125, jitter: 10, kilobytes: 75 };
  expect('collapse on a long route', play(far, { ...far, mbps: 2 }), 2.5, 1500);
});
