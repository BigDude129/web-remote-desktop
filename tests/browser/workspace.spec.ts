import { test, expect, type Locator, type Page } from '@playwright/test';
import { fixture, testPassword } from '../helpers.js';
import { mkdir } from 'node:fs/promises';

let runtime: Awaited<ReturnType<typeof fixture>>;
test.beforeEach(async () => {
  runtime = await fixture();
});
test.afterEach(async () => {
  await runtime.close();
});

async function signIn(page: Page) {
  await page.goto(runtime.config.origin);
  await page.getByLabel('계정', { exact: true }).fill(runtime.user.username);
  await page.getByLabel('비밀번호', { exact: true }).fill(testPassword);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await expect(page.getByRole('heading', { name: '내 기기', exact: true })).toBeVisible();
}

async function openInputFixture(page: Page) {
  const registered = await runtime.agentLogin();
  const agent = runtime.agentSocket(registered.token);
  await agent.json();
  await signIn(page);
  await page.getByRole('button', { name: '원격 연결', exact: true }).click();
  const start = await agent.json();
  agent.send({ type: 'ready', sessionId: start.sessionId });
  const jpeg = await page.evaluate(() => {
    const frame = document.createElement('canvas');
    frame.width = 800;
    frame.height = 450;
    return frame.toDataURL('image/jpeg').split(',')[1];
  });
  agent.ws.send(Buffer.from(jpeg, 'base64'));
  const canvas = page.locator('canvas');
  await expect(canvas).not.toHaveClass('waiting-canvas');
  const inputs = () =>
    agent.messages.map((item) => JSON.parse(item.data.toString()).input).filter(Boolean);
  return { agent, canvas, inputs, sessionId: start.sessionId };
}

// JPEG frames whose red value grows by 8 from one to the next.
async function redFrames(page: Page) {
  const frames = await page.evaluate(() =>
    Array.from({ length: 30 }, (_, i) => {
      const frame = document.createElement('canvas');
      frame.width = 320;
      frame.height = 180;
      const context = frame.getContext('2d')!;
      context.fillStyle = `rgb(${i * 8}, 0, ${255 - i * 8})`;
      context.fillRect(0, 0, 320, 180);
      return frame.toDataURL('image/jpeg').split(',')[1];
    }),
  );
  return frames.map((frame) => Buffer.from(frame, 'base64'));
}

const red = (canvas: Locator) =>
  canvas.evaluate(
    (element) => (element as HTMLCanvasElement).getContext('2d')!.getImageData(5, 5, 1, 1).data[0],
  );

test('frame rate starts at 5, goes up to 60, is remembered and fits a 320px screen', async ({
  page,
}) => {
  const { agent } = await openInputFixture(page);
  const rates = () =>
    agent.messages
      .map((item) => JSON.parse(item.data.toString()))
      .filter((message) => message.type === 'rate')
      .map((message) => message.fps);
  const selector = page.getByLabel('화면 속도');
  await expect(selector).toHaveValue('5');
  await expect.poll(rates).toEqual([5]);
  // The test agent reports an old version, which ignores the setting.
  await expect(page.getByText('PC 에이전트 0.1.4 이상에서 적용됩니다')).toBeVisible();
  await selector.selectOption('60');
  await expect.poll(rates).toEqual([5, 60]);
  await page.screenshot({ path: 'local/previews/frame-rate.png' });
  // A page that nobody sees falls back to the lowest rate.
  for (const hidden of [true, false])
    await page.evaluate((value) => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
  await expect.poll(rates).toEqual([5, 60, 5, 60]);
  // The choice belongs to this PC only.
  const { id } = runtime.store.db.prepare('SELECT id FROM devices').get()!;
  expect(
    await page.evaluate(() =>
      Object.entries(localStorage).filter(([key]) => key.startsWith('desklink.fps')),
    ),
  ).toEqual([[`desklink.fps.${id}`, '60']]);
  await page.getByRole('button', { name: '연결 종료', exact: true }).click();
  runtime.store.db.prepare("UPDATE devices SET agent_version='0.1.4'").run();
  await page.reload();
  await page.setViewportSize({ width: 320, height: 700 });
  agent.messages.length = 0;
  await page.getByRole('button', { name: '원격 연결', exact: true }).click();
  const start = await agent.json();
  agent.send({ type: 'ready', sessionId: start.sessionId });
  await expect.poll(rates).toEqual([60]);
  await expect(selector).toHaveValue('60');
  await expect(page.getByText(/현재 \d+ FPS · [\d.]+ Mbps/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const box = (await selector.boundingBox())!;
  expect(box.x >= 0 && box.x + box.width <= 320).toBe(true);
  await page.screenshot({ path: 'local/previews/frame-rate-320.png' });
});

test('a burst ends with the newest frame on screen even while decoding is slow', async ({
  page,
}) => {
  let received = 0;
  let answered = 0;
  page.on('websocket', (socket) => {
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') received++;
    });
    socket.on('framesent', ({ payload }) => {
      if (payload === '{"kind":"ack"}') answered++;
    });
  });
  const { agent, canvas, sessionId } = await openInputFixture(page);
  await page.getByLabel('화면 속도').selectOption('60');
  await page.evaluate(() => {
    const decode = window.createImageBitmap.bind(window);
    window.createImageBitmap = (async (image: Blob) => {
      do await new Promise((done) => setTimeout(done, 40));
      while (Reflect.get(window, 'decodingPaused'));
      return decode(image);
    }) as typeof window.createImageBitmap;
  });
  const frames = await redFrames(page);
  for (const frame of frames) {
    agent.ws.send(frame);
    await new Promise((done) => setTimeout(done, 16));
  }
  await expect.poll(() => red(canvas)).toBeGreaterThan(29 * 8 - 6);
  // Every frame was answered, also those that were replaced before they could be drawn.
  const flow = runtime.hub.viewers.get(sessionId)!.flow!;
  await expect.poll(() => (Reflect.get(flow, 'sent') as unknown[]).length).toBe(0);
  // Two more frames arrive while one is being decoded. None is answered before that is over.
  await page.evaluate(() => Reflect.set(window, 'decodingPaused', true));
  Reflect.set(flow, 'window', 3);
  received = answered = 0;
  for (const frame of [2, 10, 20]) agent.ws.send(frames[frame]);
  await expect.poll(() => received).toBe(3);
  await page.waitForTimeout(100);
  expect(answered).toBe(0);
  await page.evaluate(() => Reflect.set(window, 'decodingPaused', false));
  await expect.poll(async () => Math.abs((await red(canvas)) - 20 * 8)).toBeLessThan(6);
  await expect.poll(() => answered).toBe(3);
  expect(runtime.store.session(sessionId)?.state).toBe('active');
});

test('an unreadable picture is skipped, but a screen that cannot be drawn ends the session', async ({
  page,
}) => {
  const { agent, canvas, sessionId } = await openInputFixture(page);
  const frames = await redFrames(page);
  const state = () => runtime.store.session(sessionId)?.state;
  agent.ws.send(Buffer.from([0xff, 0xd8, 0, 0, 0xff, 0xd9]));
  agent.ws.send(frames[20]);
  await expect.poll(async () => Math.abs((await red(canvas)) - 20 * 8)).toBeLessThan(6);
  expect(state()).toBe('active');
  await page.evaluate(() => {
    HTMLCanvasElement.prototype.getContext = () => null;
  });
  const failing = performance.now();
  await expect
    .poll(
      () => {
        agent.ws.send(frames[10]);
        return state();
      },
      { intervals: [250], timeout: 10_000 },
    )
    .toBe('ended');
  expect(performance.now() - failing).toBeGreaterThan(2500);
  await expect(page.getByText('화면을 읽지 못했습니다. 다시 연결해 주세요.').first()).toBeVisible();
});

test('Shift stays held across typing and clicks and is released on blur', async ({ page }) => {
  const { canvas, inputs } = await openInputFixture(page);
  await canvas.focus();
  await page.keyboard.down('Shift');
  await page.keyboard.press('a');
  await canvas.click();
  await page.keyboard.up('Shift');
  await expect
    .poll(() => inputs().some((input) => input.code === 'ShiftLeft' && !input.down))
    .toBe(true);
  const down = inputs().findIndex((input) => input.code === 'ShiftLeft' && input.down);
  const up = inputs().findIndex((input) => input.code === 'ShiftLeft' && !input.down);
  expect(down).toBeGreaterThanOrEqual(0);
  expect(
    inputs()
      .slice(down + 1, up)
      .some((input) => input.code === 'KeyA' && input.down),
  ).toBe(true);
  expect(
    inputs()
      .slice(down + 1, up)
      .some((input) => input.kind === 'button' && input.down),
  ).toBe(true);
  expect(
    inputs()
      .slice(down + 1, up)
      .some((input) => input.kind === 'release'),
  ).toBe(false);
  await page.keyboard.down('Shift');
  await page.getByRole('button', { name: '문자열 입력' }).click();
  await expect
    .poll(() =>
      inputs()
        .slice(up + 1)
        .some((input) => input.kind === 'release'),
    )
    .toBe(true);
  await page.keyboard.up('Shift');
});

test('letterboxed screen maps clicks to the image and ignores padding', async ({ page }) => {
  const { canvas, inputs } = await openInputFixture(page);
  await canvas.evaluate((element) => {
    element.style.width = '600px';
    element.style.height = '500px';
    element.style.maxWidth = 'none';
    element.style.maxHeight = 'none';
  });
  // 800:450 content occupies 600x337.5, centered in a 600x500 canvas box.
  await canvas.click({ position: { x: 150, y: 115 } });
  await expect.poll(() => inputs().filter((input) => input.kind === 'button').length).toBe(2);
  const down = inputs().findIndex((input) => input.kind === 'button' && input.down);
  expect(inputs()[down - 1].kind).toBe('move');
  expect(inputs()[down - 1].x).toBeCloseTo(0.25, 2);
  expect(inputs()[down - 1].y).toBeCloseTo(0.1, 2);
  await canvas.click({ position: { x: 150, y: 20 } });
  await canvas.dispatchEvent('keydown', { code: 'KeyA' });
  await expect.poll(() => inputs().some((input) => input.code === 'KeyA')).toBe(true);
  expect(inputs().filter((input) => input.kind === 'button')).toHaveLength(2);
});

test('send congestion preserves click coordinates and releases, and fails visibly at the hard limit', async ({
  page,
}) => {
  const { canvas, inputs, sessionId } = await openInputFixture(page);
  await page.evaluate(() => {
    Object.defineProperty(WebSocket.prototype, 'bufferedAmount', {
      configurable: true,
      get: () => 96 * 1024,
    });
  });
  await canvas.click();
  await page.keyboard.down('Control');
  await page.getByRole('button', { name: '문자열 입력' }).click();
  await expect.poll(() => inputs().some((input) => input.kind === 'release')).toBe(true);
  const buttons = inputs().filter((input) => input.kind === 'button');
  expect(buttons.map((input) => input.down)).toEqual([true, false]);
  const down = inputs().findIndex((input) => input.kind === 'button' && input.down);
  expect(inputs()[down - 1].kind).toBe('move');
  expect(inputs().some((input) => input.code === 'ControlLeft' && input.down)).toBe(true);
  await page.keyboard.up('Control');
  await page.getByLabel('한글 · 모바일 입력').fill('전송 실패 시 보존');
  await page.evaluate(() => {
    Object.defineProperty(WebSocket.prototype, 'bufferedAmount', {
      configurable: true,
      get: () => 256 * 1024,
    });
  });
  await page.getByRole('button', { name: '전송', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('입력 전송이 지연');
  await expect(page.getByLabel('한글 · 모바일 입력')).toHaveValue('전송 실패 시 보존');
  await expect.poll(() => runtime.store.session(sessionId)?.state).toBe('ended');
});

test('login, empty state, installation guide and logout', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(runtime.config.origin);
  await mkdir('local/previews', { recursive: true });
  await page.screenshot({ path: 'local/previews/login.png', fullPage: true });
  await page.getByLabel('계정', { exact: true }).fill(runtime.user.username);
  await page.getByLabel('비밀번호', { exact: true }).fill('wrong-password');
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('계정 또는 비밀번호');
  await page.getByLabel('비밀번호', { exact: true }).fill(testPassword);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await expect(page.getByText('첫 번째 PC를 연결해 보세요')).toBeVisible();
  await page.getByRole('button', { name: '기기 연결', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('dialog')).toContainText(runtime.config.origin);
  await page.getByRole('button', { name: '설치 안내 닫기' }).click();
  await page.getByRole('button', { name: '로그아웃', exact: true }).click();
  await expect(page.getByRole('heading', { name: '내 작업 공간에 로그인' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('device filtering, real WebSocket canvas rendering, keyboard and Korean text relay', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const registered = await runtime.agentLogin();
  const agent = runtime.agentSocket(registered.token);
  await agent.json();
  runtime.store.db
    .prepare('UPDATE devices SET name=? WHERE id=?')
    .run('Design workstation', registered.deviceId);
  runtime.store.registerDevice(runtime.user.id, 'office', 'Office PC', 'windows', '0.1.0');
  runtime.store.registerDevice(runtime.user.id, 'home', 'Home desktop', 'windows', '0.1.0');
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Design workstation' })).toBeVisible();
  await page.screenshot({ path: 'local/previews/dashboard.png', fullPage: true });
  await page.getByRole('textbox', { name: '기기 검색' }).fill('Office');
  await expect(page.getByRole('heading', { name: 'Design workstation' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Office PC' })).toBeVisible();
  await page.getByRole('textbox', { name: '기기 검색' }).clear();
  await page.locator('.filter-tabs').getByRole('button', { name: '온라인' }).click();
  await expect(page.locator('.device-card')).toHaveCount(1);
  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 450;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#194e7d';
    context.fillRect(0, 0, 800, 450);
    context.fillStyle = '#fff';
    context.font = '24px sans-serif';
    context.fillText('DeskLink transport test', 60, 200);
    return canvas.toDataURL('image/jpeg').split(',')[1];
  });
  await page.getByRole('button', { name: '원격 연결', exact: true }).click();
  const start = await agent.json();
  expect(start.type).toBe('start');
  agent.send({ type: 'ready', sessionId: start.sessionId });
  agent.ws.send(Buffer.from(jpeg, 'base64'));
  const canvas = page.getByLabel('원격 Windows 화면. 클릭하면 키보드와 마우스로 조작합니다.');
  await expect(canvas).toBeVisible();
  await expect
    .poll(() => canvas.evaluate((element) => (element as HTMLCanvasElement).width))
    .toBe(800);
  await canvas.focus();
  await canvas.click();
  await canvas.hover();
  await page.mouse.wheel(0, 120);
  await page.keyboard.press('a');
  await page.getByRole('button', { name: '문자열 입력' }).click();
  await page.getByLabel('한글 · 모바일 입력').fill('한글 abc 123 테스트');
  await page.getByRole('button', { name: '전송', exact: true }).click();
  await expect
    .poll(() =>
      agent.messages
        .filter((message) => !message.binary)
        .map((message) => JSON.parse(message.data.toString()))
        .some((message) => message.input?.text === '한글 abc 123 테스트'),
    )
    .toBe(true);
  const inputs = agent.messages
    .map((message) => JSON.parse(message.data.toString()))
    .filter((message) => message.type === 'input');
  expect(inputs.some((message) => message.input.code === 'KeyA' && message.input.down)).toBe(true);
  expect(inputs.some((message) => message.input.kind === 'button' && message.input.down)).toBe(
    true,
  );
  expect(
    inputs.some(
      (message) => message.input.kind === 'move' && Math.abs(message.input.x - 0.5) < 0.03,
    ),
  ).toBe(true);
  expect(
    inputs.some((message) => message.input.kind === 'wheel' && message.input.delta === -120),
  ).toBe(true);
  expect(inputs.some((message) => message.input.kind === 'release')).toBe(true);
  await page.getByRole('button', { name: '연결 종료', exact: true }).click();
  await expect(page.getByRole('heading', { name: '내 기기', exact: true })).toBeVisible();
  expect(runtime.store.session(start.sessionId)?.state).toBe('ended');
  expect(errors).toEqual([]);
});

test('mobile layout stays within viewport and installation dialog works', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await expect(page.getByText('첫 번째 PC를 연결해 보세요')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: 'local/previews/mobile.png', fullPage: true });
  await page.getByRole('button', { name: '기기 연결', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(
    await page
      .getByRole('dialog')
      .evaluate((element) => element.getBoundingClientRect().right <= innerWidth),
  ).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: '연결 기록', exact: true }).click();
  await expect(page.getByText('웹 로그인', { exact: true })).toBeVisible();
});

test('input failure keeps screen visible, pauses controls and allows explicit retry', async ({
  page,
}) => {
  const registered = await runtime.agentLogin();
  const agent = runtime.agentSocket(registered.token);
  await agent.json();
  await signIn(page);
  await page.getByRole('button', { name: '원격 연결', exact: true }).click();
  const start = await agent.json();
  agent.send({ type: 'ready', sessionId: start.sessionId, inputRecovery: true });
  const jpeg = await page.evaluate(() => {
    const target = document.createElement('canvas');
    target.width = 640;
    target.height = 360;
    return target.toDataURL('image/jpeg').split(',')[1];
  });
  agent.ws.send(Buffer.from(jpeg, 'base64'));
  const canvas = page.locator('canvas');
  await expect(canvas).not.toHaveClass('waiting-canvas');
  agent.send({
    type: 'warning',
    sessionId: start.sessionId,
    code: 'input_failed',
    operation: 'move',
    nativeError: 5,
  });
  await expect(page.getByRole('alert')).toContainText('화면은 계속 볼 수 있습니다');
  await expect(page.getByRole('heading', { name: '연결이 종료되었습니다' })).toHaveCount(0);
  await expect
    .poll(() =>
      agent.messages.some((item) => JSON.parse(item.data.toString()).input?.kind === 'release'),
    )
    .toBe(true);
  agent.messages.splice(0);
  await canvas.click();
  await page.getByRole('button', { name: '입력 다시 시도', exact: true }).click();
  await expect
    .poll(() =>
      agent.messages.some((item) => JSON.parse(item.data.toString()).input?.kind === 'resume'),
    )
    .toBe(true);
  const beforeRetry = agent.messages
    .map((item) => JSON.parse(item.data.toString()))
    .map((item) => item.input?.kind);
  expect(beforeRetry).not.toContain('button');
  expect(beforeRetry).not.toContain('move');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await canvas.click();
  await expect
    .poll(() =>
      agent.messages.some((item) => JSON.parse(item.data.toString()).input?.kind === 'button'),
    )
    .toBe(true);
});

test('held modifier survives normal pointer release and is released on blur', async ({ page }) => {
  const registered = await runtime.agentLogin();
  const agent = runtime.agentSocket(registered.token);
  await agent.json();
  await signIn(page);
  await page.getByRole('button', { name: '원격 연결', exact: true }).click();
  const start = await agent.json();
  agent.send({ type: 'ready', sessionId: start.sessionId });
  const jpeg = await page.evaluate(() => {
    const target = document.createElement('canvas');
    target.width = 800;
    target.height = 450;
    return target.toDataURL('image/jpeg').split(',')[1];
  });
  agent.ws.send(Buffer.from(jpeg, 'base64'));
  const canvas = page.getByLabel('원격 Windows 화면. 클릭하면 키보드와 마우스로 조작합니다.');
  await expect(canvas).toHaveAttribute('tabindex', '0');
  await expect(canvas).not.toHaveClass('waiting-canvas');
  await canvas.focus();
  await page.keyboard.down('Control');
  await canvas.click();
  await canvas.click();
  await page.keyboard.up('Control');
  const inputs = () =>
    agent.messages
      .filter((item) => !item.binary)
      .map((item) => JSON.parse(item.data.toString()))
      .filter((item) => item.type === 'input')
      .map((item) => item.input);
  await expect
    .poll(() => inputs().some((input) => input.code === 'ControlLeft' && !input.down))
    .toBe(true);
  const events = inputs();
  const down = events.findIndex((input) => input.code === 'ControlLeft' && input.down);
  const up = events.findIndex((input) => input.code === 'ControlLeft' && !input.down);
  expect(down).toBeGreaterThanOrEqual(0);
  expect(events.slice(down + 1, up).filter((input) => input.kind === 'release')).toHaveLength(0);
  const beforeBlur = inputs().length;
  await page.keyboard.down('Control');
  await page.getByRole('button', { name: '문자열 입력' }).click();
  await expect
    .poll(() =>
      inputs()
        .slice(beforeBlur)
        .some((input) => input.kind === 'release'),
    )
    .toBe(true);
  await page.keyboard.up('Control');
  await page.getByRole('button', { name: '문자열 입력' }).click();
  await canvas.focus();
  await canvas.hover();
  const beforeLostCapture = inputs().length;
  await page.keyboard.down('Control');
  await canvas.evaluate((element) => {
    element.addEventListener(
      'gotpointercapture',
      (event) => {
        element.releasePointerCapture((event as PointerEvent).pointerId);
      },
      { once: true },
    );
  });
  await page.mouse.down();
  await page.mouse.move(750, 500);
  await page.mouse.move(760, 510);
  await expect
    .poll(() =>
      inputs()
        .slice(beforeLostCapture)
        .some((input) => input.kind === 'release'),
    )
    .toBe(true);
  await page.mouse.up();
  await page.keyboard.up('Control');
});
test('iPad Caps Lock maps to one complete Hangul toggle and can be disabled', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 });
  });
  const registered = await runtime.agentLogin();
  const agent = runtime.agentSocket(registered.token);
  await agent.json();
  await signIn(page);
  await page.getByRole('button', { name: '원격 연결', exact: true }).click();
  const start = await agent.json();
  agent.send({ type: 'ready', sessionId: start.sessionId });
  const canvas = page.locator('canvas');
  await expect(canvas).toHaveAttribute('tabindex', '0');
  await page.getByText('키보드 설정 · iPad 한/영', { exact: true }).click();
  const setting = page.getByLabel('Caps Lock을 원격 PC 한/영키로 사용');
  await expect(setting).toBeChecked();
  const jpeg = await page.evaluate(() => {
    const frame = document.createElement('canvas');
    frame.width = 640;
    frame.height = 360;
    return frame.toDataURL('image/jpeg').split(',')[1];
  });
  agent.ws.send(Buffer.from(jpeg, 'base64'));
  await expect(canvas).not.toHaveClass('waiting-canvas');
  await page.getByRole('button', { name: 'PC Caps Lock 전환', exact: true }).click();
  await expect
    .poll(
      () =>
        agent.messages.filter((item) => JSON.parse(item.data.toString()).input?.code === 'CapsLock')
          .length,
    )
    .toBe(2);
  const capsInputs = agent.messages
    .map((item) => JSON.parse(item.data.toString()).input)
    .filter((input) => input?.code === 'CapsLock');
  expect(capsInputs).toEqual([
    { kind: 'key', code: 'CapsLock', down: true },
    { kind: 'key', code: 'CapsLock', down: false },
  ]);
  await expect(canvas).toBeFocused();
  agent.messages.splice(0);
  const keys = () =>
    agent.messages
      .map((item) => JSON.parse(item.data.toString()).input)
      .filter((input) => input?.kind === 'key');
  await canvas.dispatchEvent('keydown', { code: 'CapsLock', key: 'CapsLock' });
  await expect.poll(() => keys().length).toBe(2);
  expect(keys()).toEqual([
    { kind: 'key', code: 'Lang1', down: true },
    { kind: 'key', code: 'Lang1', down: false },
  ]);
  await canvas.dispatchEvent('keydown', { code: 'CapsLock', repeat: true });
  await canvas.dispatchEvent('keyup', { code: 'CapsLock' });
  // An ordinary key is a relay barrier for the negative repeat/keyup assertion.
  await canvas.dispatchEvent('keydown', { code: 'KeyA' });
  await expect.poll(() => keys().length).toBe(3);
  expect(keys()[2].code).toBe('KeyA');
  await setting.uncheck();
  await canvas.dispatchEvent('keydown', { code: 'CapsLock' });
  await canvas.dispatchEvent('keyup', { code: 'CapsLock' });
  await expect.poll(() => keys().length).toBe(5);
  expect(
    keys()
      .slice(-2)
      .map((input) => input.code),
  ).toEqual(['CapsLock', 'CapsLock']);
  expect(await page.evaluate(() => localStorage.getItem('desklink.capsAsHangul'))).toBe('false');
  await page.getByRole('button', { name: '문자열 입력' }).click();
  await page.getByLabel('한글 · 모바일 입력').dispatchEvent('keydown', { code: 'CapsLock' });
  await canvas.dispatchEvent('keydown', { code: 'KeyB' });
  await expect.poll(() => keys().length).toBe(6);
  expect(keys()[5].code).toBe('KeyB');
});
