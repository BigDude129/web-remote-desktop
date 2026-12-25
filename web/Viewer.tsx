import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Expand, Keyboard, Monitor, Send, X } from 'lucide-react';
import {
  frameRates,
  keyCodes,
  type Device,
  type FrameRate,
  type RemoteSession,
  type ViewerMessage,
} from '../shared/protocol.js';
import { newerVersion } from '../shared/releases.js';

const RATE_AGENT_VERSION = '0.1.4';

const reasons: Record<string, string> = {
  agent_disconnected: '에이전트 연결이 끊겼습니다.',
  agent_logout: '에이전트에서 로그아웃했습니다.',
  device_revoked: '기기의 원격 허용이 해제되었습니다.',
  auth_expired: '로그인 시간이 만료되었습니다.',
  session_expired: '30분 세션이 종료되었습니다. 다시 연결할 수 있습니다.',
  desktop_unavailable: 'Windows 화면이 잠겼거나 현재 데스크톱에 접근할 수 없습니다.',
  capture_failed: 'Windows 화면을 캡처하지 못했습니다.',
  input_failed: 'Windows에서 입력을 처리하지 못했습니다.',
  connect_timeout: '에이전트의 응답 시간이 초과되었습니다.',
  server_shutdown: '서버가 종료되었습니다.',
  viewer_timeout: '브라우저 연결 응답 시간이 초과되었습니다. 다시 연결해 주세요.',
  agent_replaced: '에이전트가 다시 로그인했습니다.',
  agent_slow: '에이전트로 입력을 보내는 연결이 지연되어 종료했습니다. 다시 연결해 주세요.',
  user_ended: '연결을 종료했습니다.',
};

export function Viewer({
  device,
  session,
  onClose,
}: {
  device: Device;
  session: RemoteSession;
  onClose: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const ws = useRef<WebSocket | null>(null);
  const active = useRef(false);
  const inputBlocked = useRef(false);
  const [inputWarning, setInputWarning] = useState('');
  const [status, setStatus] = useState('에이전트에 연결하는 중…');
  const [ready, setReady] = useState(false);
  const [ended, setEnded] = useState(false);
  const [hasFrame, setHasFrame] = useState(false);
  const [text, setText] = useState('');
  const [showText, setShowText] = useState(false);
  const [capsAsHangul, setCapsAsHangul] = useState(() => {
    try {
      const saved = localStorage.getItem('desklink.capsAsHangul');
      if (saved !== null) return saved === 'true';
    } catch {
      /* Storage may be unavailable in private browsing. */
    }
    return (
      /iPad/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
    );
  });
  const rateKey = `desklink.fps.${device.id}`;
  const [fps, setFps] = useState<FrameRate>(() => {
    try {
      const saved = Number(localStorage.getItem(rateKey));
      return frameRates.find((rate) => rate === saved) ?? 5;
    } catch {
      return 5;
    }
  });
  const selectedFps = useRef(fps);
  const received = useRef({ frames: 0, bytes: 0 });
  const [traffic, setTraffic] = useState({ fps: 0, mbps: 0 });
  const lastMove = useRef(0);
  const pressedPointer = useRef<number | null>(null);

  function send(input: ViewerMessage, essential = false) {
    if (inputBlocked.current && !['release', 'resume', 'rate', 'ack'].includes(input.kind))
      return false;
    const socket = ws.current;
    if (!active.current || socket?.readyState !== WebSocket.OPEN) return false;
    if (socket.bufferedAmount >= 256 * 1024) {
      active.current = false;
      setReady(false);
      setEnded(true);
      setStatus(
        '입력 전송이 지연되어 연결을 종료했습니다. 네트워크를 확인하고 다시 연결해 주세요.',
      );
      socket.close(1000, 'input_backpressure');
      return false;
    }
    // Only disposable hover/move updates may be dropped. Never silently lose a release.
    if (input.kind === 'move' && !essential && socket.bufferedAmount >= 64 * 1024) return false;
    socket.send(JSON.stringify(input));
    return true;
  }
  // Nobody watches a hidden page, but it would keep receiving at full rate.
  const requestRate = () => send({ kind: 'rate', fps: document.hidden ? 5 : selectedFps.current });
  const release = () => {
    pressedPointer.current = null;
    send({ kind: 'release' });
  };

  useEffect(() => {
    let disposed = false;
    let drawing = false;
    let acknowledging = false;
    let unanswered = 0;
    let failingSince: number | undefined;
    let waiting: Blob | undefined;
    // Frames that arrive while one is being decoded replace each other, so the newest is always
    // drawn and the last change on the remote screen is never skipped. Replaced frames are
    // acknowledged with the drawn one: when drawing stalls, the relay stops sending.
    const draw = async () => {
      drawing = true;
      while (waiting && !disposed) {
        const image = waiting;
        const answers = unanswered;
        waiting = undefined;
        unanswered = 0;
        let bitmap: ImageBitmap | undefined;
        try {
          bitmap = await createImageBitmap(image);
          const target = canvas.current;
          if (!disposed && target && active.current) {
            if (target.width !== bitmap.width) target.width = bitmap.width;
            if (target.height !== bitmap.height) target.height = bitmap.height;
            target.getContext('2d')!.drawImage(bitmap, 0, 0);
            received.current.frames++;
            setHasFrame(true);
          }
          failingSince = undefined;
        } catch {
          // The next picture makes up for an unreadable one. When none can be shown for three
          // seconds, receiving more of them is a waste.
          failingSince ??= performance.now();
          if (!disposed && performance.now() - failingSince > 3000) {
            setStatus('화면을 읽지 못했습니다. 다시 연결해 주세요.');
            socket.close();
          }
        } finally {
          bitmap?.close();
        }
        for (let i = 0; i < answers; i++) send({ kind: 'ack' });
      }
      drawing = false;
    };
    const socket = new WebSocket(
      `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws/viewer/${session.id}`,
    );
    ws.current = socket;
    socket.onmessage = (event) => {
      if (typeof event.data === 'string') {
        const message = JSON.parse(event.data);
        if (message.type === 'ready') {
          active.current = true;
          setReady(true);
          setStatus('연결됨 · 화면을 클릭해 조작하세요');
          requestRate();
        }
        if (message.type === 'rate') acknowledging = true;
        if (message.type === 'warning' && message.code === 'input_failed') {
          inputBlocked.current = true;
          release();
          setInputWarning(
            `Windows가 입력을 거부했습니다 (${message.operation} / ${message.nativeError}). 화면은 계속 볼 수 있습니다. 대상 앱을 확인한 뒤 입력을 다시 시도하세요.`,
          );
          setStatus('연결됨 · 입력 일시 중지');
        }
        if (message.type === 'ended') {
          active.current = false;
          setReady(false);
          setEnded(true);
          setStatus(reasons[message.reason] ?? '원격 연결이 종료되었습니다.');
        }
        return;
      }
      if (disposed) return;
      waiting = event.data as Blob;
      received.current.bytes += waiting.size;
      if (acknowledging) unanswered++;
      if (!drawing) void draw();
    };
    socket.onerror = () => {
      if (!disposed) setStatus('원격 연결을 열지 못했습니다.');
    };
    socket.onclose = () => {
      active.current = false;
      if (!disposed) {
        setReady(false);
        setEnded(true);
        setStatus((current) =>
          current.startsWith('연결됨') || current.startsWith('에이전트')
            ? '원격 연결이 종료되었습니다.'
            : current,
        );
      }
    };
    const blur = () => release();
    const visibility = () => {
      if (document.hidden) release();
      requestRate();
    };
    window.addEventListener('blur', blur);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      disposed = true;
      release();
      active.current = false;
      socket.close();
      ws.current = null;
      window.removeEventListener('blur', blur);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [session.id]);

  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      send({
        kind: 'wheel',
        delta: Math.max(
          -1200,
          Math.min(1200, Math.round(-event.deltaY * (event.deltaMode === 1 ? 30 : 1))),
        ),
      });
    };
    target.addEventListener('wheel', wheel, { passive: false });
    return () => target.removeEventListener('wheel', wheel);
  }, []);

  useEffect(() => {
    if (!ready) return;
    let since = performance.now();
    const timer = setInterval(() => {
      const { frames, bytes } = received.current;
      // Timers of a hidden page run late.
      const seconds = (performance.now() - since) / 1000;
      since = performance.now();
      received.current = { frames: 0, bytes: 0 };
      setTraffic({ fps: Math.round(frames / seconds), mbps: (bytes * 8) / seconds / 1e6 });
    }, 1000);
    return () => {
      clearInterval(timer);
      setTraffic({ fps: 0, mbps: 0 });
    };
  }, [ready]);

  function selectFps(rate: FrameRate) {
    setFps(rate);
    selectedFps.current = rate;
    requestRate();
    try {
      localStorage.setItem(rateKey, String(rate));
    } catch {
      /* Keep the setting for this session when storage is unavailable. */
    }
  }

  function position(event: React.PointerEvent<HTMLCanvasElement>, force = false) {
    if (!force && performance.now() - lastMove.current < 25) return false;
    lastMove.current = performance.now();
    const target = event.currentTarget;
    const rect = target.getBoundingClientRect();
    const scale = Math.min(rect.width / target.width, rect.height / target.height);
    if (scale <= 0) return false;
    const width = target.width * scale;
    const height = target.height * scale;
    const x = (event.clientX - rect.left - (rect.width - width) / 2) / width;
    const y = (event.clientY - rect.top - (rect.height - height) / 2) / height;
    if (pressedPointer.current === null && (x < 0 || x > 1 || y < 0 || y > 1)) return false;
    return send(
      { kind: 'move', x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) },
      force,
    );
  }
  function key(event: React.KeyboardEvent, down: boolean) {
    if (capsAsHangul && event.code === 'CapsLock') {
      event.preventDefault();
      // Apple keyboards may omit keyup: send one complete toggle per non-repeat keydown.
      if (down && !event.repeat) special('Lang1');
      return;
    }
    if (event.nativeEvent.isComposing || event.code === 'Process') return;
    if (keyCodes.includes(event.code as (typeof keyCodes)[number])) {
      event.preventDefault();
      send({ kind: 'key', code: event.code, down });
    }
  }
  function special(code: string) {
    send({ kind: 'key', code, down: true });
    send({ kind: 'key', code, down: false });
  }

  return (
    <div className="viewer">
      <header className="viewer-bar">
        <button className="icon-button" onClick={onClose} aria-label="기기 목록으로 돌아가기">
          <ArrowLeft size={20} />
        </button>
        <Monitor size={20} />
        <div>
          <strong>{device.name}</strong>
          <small role="status">{status}</small>
        </div>
        <div className="viewer-actions">
          <button className="subtle-button" onClick={() => setShowText(!showText)}>
            <Keyboard size={16} /> 문자열 입력
          </button>
          <button
            className="icon-button"
            aria-label="전체 화면"
            onClick={() => {
              surface.current
                ?.requestFullscreen?.()
                .catch(() => setStatus('이 브라우저에서는 전체 화면을 사용할 수 없습니다.'));
            }}
          >
            <Expand size={18} />
          </button>
          <button className="danger-button" onClick={onClose}>
            <X size={16} /> 연결 종료
          </button>
        </div>
      </header>
      {inputWarning && !ended && (
        <div className="input-warning" role="alert">
          <span>{inputWarning}</span>
          <button
            className="subtle-button"
            disabled={!ready}
            onClick={() => {
              if (!send({ kind: 'resume' })) return;
              inputBlocked.current = false;
              setInputWarning('');
              setStatus('연결됨 · 입력 재시도');
            }}
          >
            입력 다시 시도
          </button>
        </div>
      )}
      <div className="remote-surface" ref={surface}>
        <canvas
          ref={canvas}
          width={1280}
          height={720}
          tabIndex={ready ? 0 : -1}
          aria-label="원격 Windows 화면. 클릭하면 키보드와 마우스로 조작합니다."
          className={hasFrame ? '' : 'waiting-canvas'}
          onBlur={release}
          onContextMenu={(event) => event.preventDefault()}
          onKeyDown={(event) => key(event, true)}
          onKeyUp={(event) => key(event, false)}
          onPointerMove={(event) => position(event)}
          onPointerDown={(event) => {
            if (
              !ready ||
              !hasFrame ||
              inputBlocked.current ||
              pressedPointer.current !== null ||
              ![0, 1, 2].includes(event.button)
            )
              return;
            event.preventDefault();
            if (!position(event, true)) return;
            event.currentTarget.focus();
            pressedPointer.current = event.pointerId;
            event.currentTarget.setPointerCapture(event.pointerId);
            send({
              kind: 'button',
              button: event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left',
              down: true,
            });
          }}
          onPointerUp={(event) => {
            if (pressedPointer.current !== event.pointerId) return;
            position(event, true);
            send({
              kind: 'button',
              button: event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left',
              down: false,
            });
            pressedPointer.current = null;
            if (event.currentTarget.hasPointerCapture(event.pointerId))
              event.currentTarget.releasePointerCapture(event.pointerId);
          }}
          onPointerCancel={release}
          onLostPointerCapture={(event) => {
            if (pressedPointer.current === event.pointerId) release();
          }}
        />
        {(!hasFrame || ended) && (
          <div className="screen-message">
            <Monitor size={40} />
            <h2>{ended ? '연결이 종료되었습니다' : '내 PC 화면을 가져오고 있어요'}</h2>
            <p>{status}</p>
            {ended && (
              <button className="primary-button" onClick={onClose}>
                기기 목록으로
              </button>
            )}
          </div>
        )}
      </div>
      {showText && (
        <form
          className="text-send"
          onSubmit={(event) => {
            event.preventDefault();
            if (text && send({ kind: 'text', text })) {
              setText('');
            }
          }}
        >
          <label htmlFor="remote-text">한글 · 모바일 입력</label>
          <input
            id="remote-text"
            value={text}
            onChange={(event) => setText(event.target.value)}
            maxLength={2000}
            placeholder="여기서 문장을 완성한 뒤 전송하세요"
          />
          <button className="primary-button" disabled={!ready || !text}>
            <Send size={16} /> 전송
          </button>
        </form>
      )}
      <details className="keyboard-settings">
        <summary>키보드 설정 · iPad 한/영</summary>
        <label>
          <input
            type="checkbox"
            checked={capsAsHangul}
            onChange={(event) => {
              release();
              setCapsAsHangul(event.target.checked);
              try {
                localStorage.setItem('desklink.capsAsHangul', String(event.target.checked));
              } catch {
                /* Keep the setting for this session when storage is unavailable. */
              }
            }}
          />
          Caps Lock을 원격 PC 한/영키로 사용
        </label>
        <button
          className="subtle-button"
          disabled={!ready || !!inputWarning}
          onClick={() => {
            release();
            special('CapsLock');
            canvas.current?.focus();
          }}
        >
          PC Caps Lock 전환
        </button>
        <p>
          영어가 계속 대문자로 입력되면 위 버튼을 한 번 누른 뒤 확인하세요. PC의 대문자 잠금을
          반대로 전환합니다. 한/영 전환과는 별개이며, 현재 PC 잠금 상태는 이 페이지에 표시되지
          않습니다.
        </p>
        <p>
          원격 화면을 터치해 키보드 초점을 맞추세요. iPad에서는 입력 언어를 영어로 두고, 설정 → 일반
          → 키보드 → 하드웨어 키보드에서 Caps Lock으로 언어 전환을 끄세요. iPad가 먼저 처리한 키는
          이 페이지에 전달되지 않을 수 있습니다. 동작하지 않으면 아래 한/영 버튼이나 문자열 입력을
          사용하세요.
        </p>
      </details>
      <footer className="viewer-footer">
        <span>
          <i className={ready ? 'status-dot' : 'status-dot offline'} />{' '}
          {ready ? '원격 제어 활성' : '원격 제어 중지'} · 최대 30분
        </span>
        <div>
          {['Escape', 'Tab', 'PageUp', 'PageDown', 'Lang1'].map((code) => (
            <button disabled={!ready} key={code} onClick={() => special(code)}>
              {code === 'Lang1' ? '한/영' : code === 'Escape' ? 'Esc' : code}
            </button>
          ))}
        </div>
        <div className="frame-rate">
          <label htmlFor="frame-rate">화면 속도</label>
          <select
            id="frame-rate"
            value={fps}
            onChange={(event) => selectFps(Number(event.target.value) as FrameRate)}
          >
            {frameRates.map((rate) => (
              <option key={rate} value={rate}>
                최대 {rate} FPS{rate === 5 ? ' (기본)' : ''}
              </option>
            ))}
          </select>
          <span>
            {newerVersion(RATE_AGENT_VERSION, device.agentVersion)
              ? `PC 에이전트 ${RATE_AGENT_VERSION} 이상에서 적용됩니다 (현재 ${device.agentVersion})`
              : `현재 ${traffic.fps} FPS · ${traffic.mbps.toFixed(1)} Mbps (시간당 약 ${(traffic.mbps * 0.45).toFixed(1)} GB)`}
          </span>
        </div>
      </footer>
    </div>
  );
}
