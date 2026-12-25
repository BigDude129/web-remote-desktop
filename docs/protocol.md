# HTTP / WebSocket 규약 v1

2026-10-15 / 구현 기준: `server/app.ts`, `server/hub.ts`, `shared/protocol.ts`, `AgentClient.cs`.

UTF-8 JSON, HTTP 본문 최대 16 KiB. ID는 UUID, 시간은 Unix milliseconds. API는 `Cache-Control: no-store`. 실패는 `{ "error": "표시할 메시지" }`이며 비밀값/스택을 넣지 않는다.

## HTTP

웹 로그인/쓰기는 `Origin=PUBLIC_ORIGIN` 필수. HttpOnly `desklink_session` 쿠키와 로그인/me에서 받은 메모리의 `csrfToken`을 사용한다. 쓰기 헤더는 `X-CSRF-Token`이다. 네이티브 HTTP는 `X-DeskLink-Agent: 1`, 로그인 후 `Authorization: Bearer ...`이며 Origin을 거부한다. 토큰을 query string에 넣지 않는다.

| 메서드 / 경로 | 인증 | 요청 → 결과 |
|---|---|---|
| GET /healthz | 없음 | `{status:"ok"}` |
| POST /api/auth/login | Origin/제한 | `{username,password}` → `{user,csrfToken,expiresAt}` + 쿠키 |
| GET /api/auth/me | 웹 | `{user,csrfToken,expiresAt}` |
| POST /api/auth/logout | 웹+CSRF | 204; 해당 로그인 연결 종료 |
| POST /api/agent/login | native/제한 | 아래 등록 본문 → `{token,deviceId,expiresAt,protocolVersion:1}` |
| POST /api/agent/logout | native+Bearer | 204; agent/기기 연결 종료 |
| GET /api/devices | 웹 | `{devices:[Device]}`; 자기 소유 기기만 |
| POST /api/devices/:id/revoke | 웹+CSRF+소유권 | 204; agent 인증 폐기, 기기 기록 유지 |
| POST /api/sessions | 웹+CSRF+소유권 | `{deviceId}` → 201 `{session:{id,deviceId,state,expiresAt}}` |
| DELETE /api/sessions/:id | 웹+CSRF+소유권 | 204; 이미 종료된 소유 세션도 204 |
| GET /api/activity | 웹 | `{events:[{id,event,deviceName,createdAt}]}` 최신 50건 |
| GET /api/agent/releases/latest | 공개 | 공개 GitHub 최신 안정 릴리즈 메타데이터; 사용자 정보 없음 |
| GET /api/agent/distribution | 웹 | GitHub 최신 우선/검증된 local fallback; `{available,source,version,protocolVersion,sha256,size,assetName,downloadUrl,releaseUrl,checkedAt,stale,error}` |
| GET /api/agent/download | 웹 | GitHub 자산으로 302 또는 로컬 Windows ZIP; 없으면 404 |
| GET /license, /licenses | 공개 | 프로젝트 MIT / 생성된 제3자 원문 고지 (text/plain) |

`Device`: `{id,name,platform,agentVersion,lastSeen,createdAt,online,busy}`. 웹은 5초마다 갱신한다. 로그인한 기기라도 agent WS가 없으면 오프라인이다.

```json
{
  "username": "your-account",
  "password": "<entered at runtime>",
  "installationId": "<persistent random UUID>",
  "name": "My Windows PC",
  "platform": "windows",
  "agentVersion": "0.1.0",
  "protocolVersion": 1
}
```

오류 상태: 400 JSON/스키마, 401 로그인 실패/만료, 403 Origin/CSRF/클라이언트 종류 불일치, 404 없거나 다른 소유자, 409 오프라인/사용 중/소비된 세션, 413 본문 초과, 429 로그인 제한. 로그인은 웹+agent 합쳐 IP당 60초에 10회, 성공 포함. proxy 설정에 따라 여러 사용자가 같은 IP 제한을 공유할 수 있다.

## 에이전트 WebSocket

`/ws/agent`, Bearer 헤더, Origin 없음. 아래 JSON을 교환하며 binary는 현재 세션의 JPEG다. protocolVersion 불일치 시 종료한다.

| 방향 | 메시지 |
|---|---|
| 서버 → agent | `{type:"welcome",protocolVersion:1,deviceId}` |
| 서버 → agent | `{type:"start",sessionId,viewer:"표시 이름"}` |
| agent → 서버 | `{type:"ready",sessionId}` |
| agent → 서버 | binary JPEG (active 동안만) |
| 서버 → agent | `{type:"input",sessionId,input:RemoteInput}` |
| 서버 → agent | `{type:"rate",sessionId,fps}` (0.1.4) |
| 서버 → agent | `{type:"stop",sessionId,reason}` |
| 서버 → agent | `{type:"revoked",reason}` 후 close |
| agent → 서버 | `{type:"error",sessionId,code}` |

error code: `capture_failed`, `desktop_unavailable`, `input_failed`. stop/단절 시 캡처와 키·버튼을 해제한다. 권한 철회 revoked는 자동 재로그인하지 않는다. 단, `revoked/server_shutdown`과 전송 연결 close는 로그인 토큰을 유지하고 기존 1~15초 재시도 루프로 연결을 복구한다. 401/403 및 server_shutdown 이외의 revoked는 로그인을 종료한다. 기존 원격 세션을 자동 복원하거나 입력을 재생하지 않는다. 캡처 종료를 기다린 뒤 다음 세션을 시작하여 이전 frame이 새 ready 뒤에 섞이지 않게 한다.

### 0.1.1 입력 실패 복구 확장

서버가 start에 `inputRecovery:true`를 제안하고 지원하는 agent만 ready에 같은 필드를 응답한다. 미협상 시 기존 규약을 유지한다. 신규 agent도 구서버의 start에 필드가 없으면 기존 ready/error만 보낸다.

협상된 세션에서 Windows 입력 API가 실패하면 agent는 `{type:"warning",sessionId,code:"input_failed",operation,nativeError}`를 보낸다. operation은 move/button/wheel/key/text, nativeError는 0 이상의 정수다. 실제 키·문자열·좌표는 진단에 포함하지 않는다. 서버는 해당 세션 viewer에 전달하고 `input.blocked.<operation>.<nativeError>`를 기록한다.

agent·서버·웹은 입력을 일시 중지하지만 JPEG 전송과 세션을 유지한다. release는 계속 허용한다. 사용자가 웹의 '입력 다시 시도'를 누르면 `{kind:"resume"}`를 보내며, agent는 추적한 키 해제를 시도한 뒤 입력을 재개한다. 실패 입력은 재전송하지 않는다. resume은 협상된 세션에서만 허용한다. 오래된 웹은 경고를 표시하지 못할 수 있으므로 서버/웹을 먼저 배포하고 새 agent를 실행한다.

잠금·보안 데스크톱·캡처 오류·잘못된 메시지는 기존처럼 종료한다. nativeError만으로 UIPI나 게임 보안 차단을 단정하지 않는다. Windows 권한을 올리거나 보안 기능을 우회하는 변경은 없다.

### 0.1.4 화면 속도와 전송량 조절

- 웹은 ready 직후와 설정을 바꿀 때 `{kind:"rate",fps}`를 보낸다. 탭이 숨겨지면 5를, 다시 보이면 선택한 값을 보낸다. fps는 5·15·30·60만 허용한다. 서버는 이를 입력으로 전달하지 않고 웹에 `{type:"rate",fps}`로 답한 뒤 agent에 `{type:"rate",sessionId,fps}`를 보낸다. 이전 agent는 모르는 type을 무시하고 5 FPS를 유지한다.
- 웹은 서버의 rate 답장 이후에 받은 JPEG마다 `{kind:"ack"}`를 한 번 보낸다. 디코딩을 기다리다 더 새로운 프레임으로 대체된 것의 ack는 그 프레임을 그린 뒤 함께 보낸다. 그리기가 멈추면 ack도 멈추고 서버는 전송을 멈춘다. 읽지 못한 프레임은 건너뛰며, 3초 동안 한 장도 그리지 못하면 웹이 연결을 끝낸다.
- 서버는 ack를 기다리는 프레임 수를 1개에서 시작해 조절한다. 기준은 혼자 전송된 프레임의 왕복 시간이다. ack가 기준에 가까우면 늘리고(최대 30개) 60ms 넘게 늦어지면 조금씩 줄인다. 기준의 2배에 60ms를 더한 것보다 늦으면 회선이 느려진 것으로 보고 그 비율만큼 한 번에 줄이고, 줄이기 전에 보낸 프레임의 ack로는 다시 조절하지 않는다. 1개까지 줄면 기준을 다시 재므로 도중에 경로가 길어지거나 프레임이 커져도 회복한다. 한도를 넘은 프레임은 최신 한 장만 보관했다가 다음 ack에 보낸다.
- ack만 보내고 데이터를 읽지 않는 viewer는 신뢰하지 않는다. viewer.bufferedAmount가 2 MiB 이상이면 새 프레임을 버린다.
- rate를 받은 agent는 화면이 바뀔 때만 최대 fps로 보내고, 변화가 없으면 마지막 JPEG를 1초마다 다시 보낸다. GDI로 캡처할 때는 앞의 JPEG와 같으면 변화가 없는 것으로 본다.
- rate를 보내지 않는 이전 웹에는 0.1.3 정책을 유지한다. agent는 200ms마다 계속 보내고 서버는 bufferedAmount가 0일 때만 전달한다.
- rate와 ack는 입력 일시 정지 중에도 처리한다. 전달한 프레임에 대한 ack는 초당 입력 제한에 세지 않고, 대응하는 프레임이 없는 ack는 센다.

서버와 웹은 함께 배포하며 agent와의 순서는 상관없다. 모두 0.1.4 이상일 때만 5 FPS를 넘는다. 서버를 이전 버전으로 되돌리면 열려 있던 웹을 새로고침해야 한다. 이전 서버는 rate를 잘못된 입력으로 보고 세션을 끝낸다. protocolVersion은 1을 유지한다.

## 브라우저 WebSocket

`/ws/viewer/:sessionId`, 생성에 사용한 웹 쿠키+정확한 Origin. query string은 거부한다. HTTP 세션 생성 후 30초 안에 1회 attach한다. 같은 사용자라도 다른 로그인으로 attach할 수 없다.

서버 → 웹: `{type:"ready"}`, `{type:"rate",fps}`(0.1.4), binary JPEG, `{type:"ended",reason}`. 웹 → 서버는 아래 입력 자체다. 쉘/파일 실행 기능은 없다.

```ts
type RemoteInput =
  | { kind: 'move'; x: number; y: number } // 각각 0..1
  | { kind: 'button'; button: 'left' | 'right' | 'middle'; down: boolean }
  | { kind: 'wheel'; delta: number } // 정수 -1200..1200, 양수 위
  | { kind: 'key'; code: string; down: boolean } // 명시적 allowlist
  | { kind: 'text'; text: string } // 1..2000 UTF-16 units
  | { kind: 'release' };
```

키 목록은 `shared/protocol.ts`의 `keyCodes`, 네이티브는 `NativeDesktop.Key`를 함께 갱신한다. 키 반복을 허용한다. 문자열은 Unicode down/up 쌍이며 OS 클립보드를 변경하지 않는다. 미지정 속성, 범위 밖 좌표, 미지원 키, binary viewer 입력을 거부한다.

정상적인 pointer-up은 해당 마우스 버튼만 해제하고, 계속 누르고 있는 Ctrl/Shift/Alt는 유지한다. 포커스 상실, pointer cancel, 버튼을 누른 상태에서의 예기치 않은 pointer capture 상실에는 `release`로 모든 입력을 해제한다. 메시지 형식과 protocolVersion은 동일하다.

## 상한과 종료

- WS hard cap 2 MiB; agent JSON 4,096자, viewer JSON 16,384자 이내 + 필드별 스키마 상한.
- viewer 입력 초당 240개, agent frame 초당 15개 상한(에이전트 기본 5). 0.1.4에서 rate를 선택하면 frame 상한은 선택한 fps의 1.25배와 15 중 큰 값이다. 속도를 낮추거나 세션을 바꿔도 이미 시작한 1초 동안은 높은 쪽 상한을 유지한다. 웹 move 약 40Hz.
- viewer 대기량 2 MiB 이상이면 frame drop; agent로 보낼 입력·rate의 대기량 256 KiB 초과 시 세션 종료(`agent_slow`).
- 0.1.3에서는 위 viewer 프레임 대기 정책을 대체한다. viewer.bufferedAmount가 0일 때만 다음 JPEG를 전달하고 대기 데이터가 있으면 새 프레임을 버린다. 목표 캡처 5 FPS 및 기존 프레임 크기 제한은 유지한다. 새 wire 필드는 없다. rate를 보내는 0.1.4 웹에는 위의 ack 정책을 적용한다.
- ShiftLeft/ShiftRight 메시지 형식은 동일하며 Windows에서 좌우 Shift 스캔 코드로 변환한다. 키 해제/포커스 상실 정책은 유지한다.
- 웹 송신 대기량 64 KiB 이상에서 일반 move만 생략한다. 클릭 직전/해제 직전 move, 버튼, 키, release는 보존한다. 256 KiB 이상에서는 전송 지연을 표시하고 `input_backpressure` close로 연결을 종료한다(서버 감사 종료 이유는 viewer_disconnected). 전송에 실패한 문자열 입력은 지우지 않는다.
- 웹 포인터 좌표는 object-fit:contain의 영상 영역을 기준으로 한다. 영상 밖 여백의 새 클릭은 무시하고, 이미 시작된 드래그는 영상 가장자리로 제한해 해제한다. Windows 이동은 기본 모니터의 SendInput 절대 좌표(0..65535)로 변환하여 버튼 입력과 순서를 유지한다.
- 양쪽 15초 ping/pong, 무응답 감지 약 30초 이내. 인증/세션 만료는 1초 점검.
- 종료 코드: `user_ended`, `web_logout`, `agent_logout`, `agent_disconnected`, `viewer_disconnected`, `viewer_timeout`, `device_revoked`, `agent_replaced`, `auth_expired`, `session_expired`, `connect_timeout`, `invalid_input`, `invalid_frame`, `invalid_agent_message`, `agent_slow`, `server_shutdown`, `server_restart` 및 capture/input 오류.

규약 변경 시 서버, 웹, 에이전트, 통합 테스트, 이 문서/CHANGELOG를 함께 갱신한다. 호환성이 깨지면 protocolVersion을 올리고 구버전 거부/업그레이드를 명시한다.

릴리즈 cache/실패/fallback/무결성 의미는 [릴리즈 절차](releases.md)에 기록한다. 공개 릴리즈 조회는 로그인이나 캡처 활성화를 요구하지 않는다. 웹과 agent의 인증 토큰은 GitHub로 전송하지 않는다.
# iPad Caps Lock 웹 매핑 (0.1.1 파일럿 후속)

`PC Caps Lock 전환` 버튼은 기존 release 및 key/CapsLock down/up을 보낸다. 물리 Caps Lock의 Lang1 매핑과 별개다. 호스트 잠금 상태 조회/동기화 메시지는 추가하지 않는다.

프로토콜 변경 없음. 옵션 활성화 시 원격 canvas의 CapsLock keydown을 기존 `key/Lang1/down:true`, `key/Lang1/down:false`로 변환한다. repeat 및 keyup은 추가 전송하지 않는다. OS가 웹에 키를 전달하지 않는 상황과 Windows IME의 실제 상태는 이 메시지로 판별할 수 없다.
