# 모아

브라우저에서 계정을 만들고, 공개 대화방에 들어가, 같은 방의 다른 사람과 메시지를 주고받는 웹앱이다. 메시지는 서버에 저장된 뒤 방에 실시간으로 전달된다.

## 할 수 있는 일

- 가입과 로그인. 액세스 토큰은 메모리에 두고, 새로고침 이후의 세션은 HttpOnly 쿠키로 유지한다.
- 공개 방 목록을 최근 활동 순으로 페이지 단위로 보고, 이름으로 찾고, 방을 만들거나 참여한다. 참여한 방은 "내 방"에 안 읽은 메시지 수와 최근 메시지 미리보기가 함께 보인다.
- 공개 방 이름은 중복할 수 있으며 만든 사람과 참여 인원으로 구별할 수 있다. 마지막 멤버가 나갔다면 다음 가입자가 소유자가 된다.
- 방 화면은 방 하나의 상세 정보만 읽어온다. 방 소유자는 이름을 바꾸거나 방을 삭제할 수 있고, 누구나 방에서 나갈 수 있다(소유자가 나가면 가장 오래된 멤버가 소유자가 된다).
- 참여한 방에서 메시지를 보낸다. 상대의 메시지는 새로고침 없이 도착한다. 액세스 토큰이 갱신되면 연결 중인 소켓에서 재인증한다.
- 긴 대화는 위로 스크롤하면 과거 이력을 이어서 불러온다. 재연결할 때는 방 참가가 끝난 뒤 빠진 순번부터 조회한다. 공백이 500건을 넘으면 최신 500건이 먼저 보이고, “여기 사이에 메시지가 더 있습니다”까지 스크롤하면 나머지를 불러온다.
- 방에 다시 들어오면 지난번에 읽은 위치부터 "여기부터 안 읽음" 구분선이 보이고, 방의 바닥을 보고 있으면 읽음 위치가 자동으로 앞선다.
- Enter로 전송하고 Shift+Enter로 줄바꿈한다(한글 조합 중 Enter는 무시, 터치 기기는 줄바꿈). 전송 중인 메시지는 즉시 목록에 보이고, 실패하면 다시 보내거나 삭제할 수 있다. 같은 메시지를 다시 보내도 중복 저장되지 않는다.
- 여러 탭을 열어도, 탭을 오래 두었다가 돌아와도, 일시적인 네트워크 장애가 있어도 로그아웃되지 않는다.

라우트와 소켓 이벤트 형식은 [`apps/api/api-spec.md`](apps/api/api-spec.md)에 있다.

## 구성

| 위치       | 역할                            | 주소                  |
| ---------- | ------------------------------- | --------------------- |
| `apps/web` | React, Vite                     | http://localhost:5173 |
| `apps/api` | Hono, Prisma, SQLite, Socket.IO | http://localhost:3000 |

개발 중에는 `localhost`를 쓴다. 웹 개발 서버(`dev`, `preview`)가 `/api`와 `/socket.io`를 API로 프록시하므로 브라우저는 http://localhost:5173 한 출처만 본다. 웹을 API와 다른 출처에 배포하려면 빌드 때 `VITE_API_ORIGIN`(예: `https://api.example.com`)을 주고 API의 `CORS_ORIGINS`에 웹 출처를 넣는다. API 상태는 http://localhost:3000/api/health (프로세스)와 http://localhost:3000/api/ready (DB 포함)에서 확인한다. 로그·지표·종료 동작은 [운영](#운영-헬스체크--로그--정상-종료)에 있다.

## 필요한 것

- Node.js `24.18.0`. 허용 범위는 `>=24.7.0 <25`이며 `.node-version`에 고정되어 있다.
- pnpm `10.18.1`. 아래 명령은 `corepack pnpm`으로 실행한다.

아래 명령은 모두 이 디렉터리(`app/`)에서 실행한다.

## 처음 실행

### 1. 의존성 설치

```powershell
corepack pnpm install
```

`better-sqlite3` 네이티브 빌드가 막히면, pnpm이 보여주는 승인 목록에서 `@prisma/engines`, `better-sqlite3`, `esbuild`, `prisma`만 허용한 뒤 같은 설치 명령을 다시 실행한다.

### 2. 환경 파일

PowerShell:

```powershell
Copy-Item apps\api\.env.example apps\api\.env
```

그 밖의 셸:

```bash
cp apps/api/.env.example apps/api/.env
```

`apps/api/.env`에서 세 값을 맞춘다.

| 변수                 | 설정                                                                                                       |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`       | `apps/api/dev.db`를 가리키는 절대 `file:` URL. 이 체크아웃은 `file:C:/project/message/app/apps/api/dev.db` |
| `JWT_SECRET`         | 32바이트 이상의 난수. 예제 문구를 그대로 두지 않는다.                                                      |
| `REFRESH_DERIVE_KEY` | 32바이트 이상의 난수. `JWT_SECRET`과 다른 값. refresh 유예 구간의 후속 토큰 계산에 쓴다.                   |

`JWT_ISSUER`는 `message-api`, `JWT_AUDIENCE`는 `message-web`, `PORT`는 `3000`이다. Prisma와 API 런타임은 같은 `DATABASE_URL`을 읽는다. `DATABASE_URL`은 `file:` URL이면 어떤 경로든 되고, `dev.db`가 아니면 개발 모드에서 경고만 낸다.

선택 변수(zod 스키마는 `apps/api/src/lib/env.ts`):

| 변수                      | 기본값                  | 설명                                                          |
| ------------------------- | ----------------------- | ------------------------------------------------------------- |
| `CORS_ORIGINS`            | `http://localhost:5173` | CORS와 Socket.IO가 허용하는 출처 목록(쉼표 구분, 정확히 일치) |
| `COOKIE_SECURE`           | `true`                  | HTTPS가 아닌 `localhost` 외 호스트에서는 `false`              |
| `CSP_MODE`                | `report-only`           | 웹 문서 CSP 적용 방식(`report-only` 또는 `enforce`)           |
| `HSTS_MAX_AGE`            | `31536000`              | `Strict-Transport-Security` max-age(초)                       |
| `LOG_LEVEL`               | `info`                  | 로그 수준(`fatal`~`trace`, `silent`). 테스트는 `silent`       |
| `SHUTDOWN_TIMEOUT_MS`     | `10000`                 | 정상 종료가 연결을 기다리는 최대 시간(ms)                     |
| `METRICS_LOG_INTERVAL_MS` | `60000`                 | `metrics` 로그 줄 간격(ms), `0`이면 끔                        |

### 3. 데이터베이스

```powershell
corepack pnpm --filter @repo/api db:migrate
corepack pnpm --filter @repo/api db:generate
corepack pnpm --filter @repo/api db:seed
```

시드는 데모 계정 둘, 방 `lhci-demo-room`, 시각이 고정된 메시지 30건을 넣는다. 다시 실행해도 같은 데이터를 유지한다.

| 아이디       | 비밀번호           |
| ------------ | ------------------ |
| `demo-alice` | `Alice-chat-2026!` |
| `demo-bob`   | `Bob-chat-2026!`   |

이 계정은 로컬 시드 전용이다.

### 4. 서버

터미널을 나눠 API와 웹을 각각 켠다.

```powershell
corepack pnpm --filter @repo/api dev
```

```powershell
corepack pnpm --filter @repo/web dev
```

한 번에 켜려면 `corepack pnpm dev`를 쓴다. 브라우저에서 http://localhost:5173 을 연다.

컴파일된 API를 쓰려면 빌드한 다음 시작한다.

```powershell
corepack pnpm --filter @repo/api build
corepack pnpm --filter @repo/api start
```

## 자주 쓰는 명령

| 목적                  | 명령                                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API와 웹을 함께 실행  | `corepack pnpm dev`                                                                                                                                                 |
| 웹과 API를 빌드       | `corepack pnpm build`                                                                                                                                               |
| 테스트                | `corepack pnpm test` (API 통합 테스트는 `os.tmpdir()` 아래 임시 SQLite를 만들어 쓰고 `dev.db`는 건드리지 않는다)                                                    |
| CI 순서대로 전체 검증 | `corepack pnpm run ci` (정적 → 단위 → 기존 통합 → 신규 통합 → 소켓 경합 → E2E). 앞 단계가 실패하면 뒤 단계는 돌지 않고, 끝나면 `dev.db`가 바뀌지 않았는지 확인한다. |
| E2E만 실행            | `corepack pnpm test:e2e`                                                                                                                                            |
| 린트                  | `corepack pnpm lint`                                                                                                                                                |
| 포맷 검사             | `corepack pnpm format:check`                                                                                                                                        |
| 시드만 다시 실행      | `corepack pnpm --filter @repo/api db:seed`                                                                                                                          |

## E2E

`apps/e2e`의 Playwright 시나리오는 임시 SQLite(`os.tmpdir()/moa-e2e-<uuid>`)와 API(3100), 웹 프리뷰(5273)를 직접 띄워 두 브라우저 컨텍스트로 돈다. 개발 중인 `dev.db`와 3000/5173 서버는 건드리지 않는다. 웹은 `CSP_MODE=enforce`로 빌드해 CSP 위반이 실제로 차단되는 상태에서 검증한다. 가입은 실행당 5건(가입 한도)에 맞춰 계정을 나눠 쓴다.

| 환경 변수                      | 설명                                                                                          |
| ------------------------------ | --------------------------------------------------------------------------------------------- |
| `E2E_BROWSER_PATH`             | 쓸 Chromium 계열 실행 파일. 없으면 puppeteer 캐시의 Chrome, 시스템 Chrome/Edge 순으로 찾는다. |
| `E2E_API_PORT`, `E2E_WEB_PORT` | 기본 3100, 5273. 이미 쓰는 포트면 다른 서버를 재사용하지 않고 중단한다.                       |
| `E2E_SERVER_LOG`               | `1`이면 서버 출력을 stderr로 흘린다.                                                          |

## 두 브라우저로 확인

Chrome 프로필을 나눠 http://localhost:5173 을 각각 연다. 같은 프로필의 탭 두 개는 쿠키를 공유해서 두 사용자로 쓸 수 없다.

1. A에서 `demo-alice`로 로그인하고 공개 방을 만든다.
2. B에서 `demo-bob`로 로그인하고 그 방의 **참여하기**를 누른다.
3. B가 메시지를 보낸다. 저장된 메시지가 B의 목록에 보이고, A에도 바로 도착해야 한다.
4. A를 새로고침한다. 로그인이 유지되고, 방에 다시 연결되며, B의 메시지가 이력에 남아 있어야 한다.
5. 활성 방에 가입하지 않은 계정으로 이력을 요청하면 `403 ROOM_FORBIDDEN`이다. 소켓 `message:send`도 같은 코드로 거절되며, 존재하지 않거나 삭제된 방으로 보내면 `ROOM_NOT_FOUND`가 반환된다. 가입은 `POST /api/rooms/:id/members/me`만 처리한다.
6. 로그인한 뒤 `POST /api/auth/refresh`를 한 번 호출하면 새 액세스 토큰과 교체된 refresh 쿠키가 온다. 방금 사용한 refresh 쿠키를 120초 안에 다시 보내면 같은 교체 쿠키와 새 액세스 토큰을 돌려준다(여러 탭·응답 유실 복구). 120초가 지난 뒤 다시 보내면 `401 SESSION_REUSED`이고 그 세션 계열이 폐기되어 교체된 쿠키도 `401`이다.
7. 로그아웃 응답은 `204`이고, 그 브라우저의 인증 소켓은 닫힌다. 만료되었거나 위조된 Bearer와 소켓 핸드셰이크는 거절된다.
8. 메시지가 많은 방에서 위로 스크롤하면 과거 이력이 앞에 붙는다. 읽는 중에 새 메시지가 와도 현재 스크롤 위치는 유지된다. 목록은 가장 최신 메시지에서 시작하고, 화면 밖 알림은 새 메시지 한 건만 읽는다.
9. 같은 프로필에서 탭을 둘 이상 열고 동시에 새로고침해도 모든 탭이 로그인 상태를 유지한다. 한 탭에서 로그아웃하면 다른 탭도 로그인 화면으로 간다.
10. 개발자 도구에서 오프라인으로 바꾼 뒤 메시지를 보내면 "전송 중"으로 남고, 온라인으로 돌아오면 자동으로 전송되어 상대에게 한 번만 도착한다. 한글 입력 중 Enter(Chrome·Safari)는 전송되지 않고, 조합이 끝난 뒤 Enter가 전송한다.
11. 화면을 옮길 때마다 탭 제목이 바뀌고 포커스가 화면 제목으로 이동한다. 운영체제의 "동작 줄이기"를 켜면 전환 애니메이션이 사라진다.

## 배포 메모

- 웹 빌드는 `dist/_headers`(Netlify·Cloudflare Pages 형식)와 `dist/security-headers.json`(프레임워크 중립)에 보안 헤더를 쓴다. 정적 호스트가 이 헤더를 응답에 붙여야 한다. `vite preview`는 같은 헤더를 직접 응답하고 `vite dev`에는 CSP가 없다.
- CSP는 `CSP_MODE=report-only`(기본)로 먼저 배포해 위반이 없는지 7일 확인한 뒤 `CSP_MODE=enforce`로 **웹을 다시 빌드**하고 API도 같은 값으로 재배포한다. 정책의 해시는 `index.html`에서 계산하므로 `index.html`(테마 스크립트)을 고치면 반드시 다시 빌드한다. 웹 빌드는 `CSP_MODE`, `HSTS_MAX_AGE`, `VITE_API_ORIGIN`을 읽는다.
- 웹 문서 정책의 `connect-src`는 같은 출처 배포에서 `'self'`만 둔다(CSP3는 같은 호스트의 ws/wss를 포함; 이를 구현하지 않은 구형 브라우저에서는 `VITE_API_ORIGIN`으로 명시 출처 배포). 엔트리 로더는 `#root` 뒤 `</body>` 직전에 삽입된다.
- CSP 위반은 `POST /api/csp-report`가 받아 API stdout에 `{"event":"csp-violation",…}` 한 줄로 남긴다. Report-Only 7일 동안 `disposition:"report"` 줄 중 앱 자체 리소스(확장 프로그램 제외)가 0건인지 센 뒤 `CSP_MODE=enforce`로 웹을 다시 빌드하고 API를 재시작한다.
- `/embed/*`는 외부 사이트 임베드용으로 예약만 해 두었고 지금은 메인 앱과 같이 `frame-ancestors 'none'`이다.
- 서버 상태(refresh 폐기 레지스트리, 레이트 리밋 저장소, Socket.IO 방, 메시지 멱등 키 정리 타이머)는 프로세스 메모리에 있으므로 인스턴스는 한 개만 띄운다.
- 리버스 프록시 뒤에서는 주소별 제한(가입, 로그인)이 프록시 주소 단위로 집계된다.

## 운영 (헬스체크 · 로그 · 정상 종료)

### 헬스체크

| 경로          | 용도      | 응답                                                                                                                                                                                                                                                        |
| ------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/health` | liveness  | 프로세스가 요청을 받으면 항상 `200 {"status":"ok"}`. DB를 보지 않으므로 DB 장애로 정상 프로세스가 재시작되지 않는다.                                                                                                                                        |
| `/api/ready`  | readiness | DB `SELECT 1`이 2초 안에 성공하면 `200 {"status":"ok"}`. 실패·시간 초과는 `503 {"status":"unavailable"}`, 종료 중은 `503 {"status":"shutting_down"}`이며 둘 다 `Retry-After: 5`가 붙는다. 원인은 응답에 싣지 않고 로그(`ready.database_failed`)에만 남긴다. |

로드 밸런서의 트래픽 판단은 `/api/ready`, 프로세스 재시작 판단은 `/api/health`를 쓴다. 두 경로 모두 `Cache-Control: no-store`다.

### 로그

표준 출력에 줄당 JSON 하나(pino)를 쓴다. 모든 줄은 `level`, `time`(ISO 8601), `event`(점으로 구분한 이름)를 가진다. 수준은 `LOG_LEVEL`로 정하고(기본 `info`, 테스트는 `silent`), 코드에서는 `src/lib/logger.ts`의 `logger`로 `logger.info({ event: "이름", ...필드 })` 형태로만 쓴다.

**개인정보·민감 데이터 규칙.** 메시지 본문, 토큰, 쿠키, 비밀번호, 사용자 이름, IP 주소, User-Agent, 쿼리 문자열은 로그 필드로 넘기지 않는다. 요청 로그는 매칭된 라우트 패턴(`/api/rooms/:id/messages`)만 남기고 실제 URL은 남기지 않으며, 일치하는 라우트가 없으면 `unmatched`로만 쓴다. `authorization`, `cookie`, `set-cookie`, `password`, `token`, `accessToken`, `refreshToken`, `text` 필드는 실수로 넘어와도 `[redacted]`로 바뀐다(이중 방어이지 허용이 아니다). Prisma 오류는 인자(메시지 본문 등)가 들어 있는 두 번째 줄부터와 스택을 버리고 첫 줄만 남긴다.

| `event`                                                                                                           | 수준                                                       | 필드                                                      |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------- |
| `http.request`                                                                                                    | info (4xx는 warn, 5xx는 error, 헬스체크는 debug)           | `requestId`, `method`, `route`, `status`, `durationMs`    |
| `http.unhandled_error`                                                                                            | error                                                      | `requestId`, `err`                                        |
| `ready.database_failed`                                                                                           | warn                                                       | `err`                                                     |
| `socket.auth_failed` (핸드셰이크 거절)                                                                            | warn                                                       | `reason`                                                  |
| `socket.connect`, `socket.disconnect`                                                                             | debug                                                      | `socketId`, (`reason`)                                    |
| `socket.sync_heads_failed`, `socket.auth_refresh_failed`, `socket.message_send_failed`, `socket.broadcast_failed` | error                                                      | `err`                                                     |
| `purge.failed`                                                                                                    | error                                                      | `job`, `err`                                              |
| `server.listening`                                                                                                | info                                                       | `port`                                                    |
| `shutdown.start`, `shutdown.done`, `shutdown.forced`, `shutdown.database_failed`                                  | info (`shutdown.forced`는 warn, `database_failed`는 error) | `reason`, `forced`, `durationMs`, `timeoutMs`, `inFlight` |
| `process.uncaught_exception`, `process.unhandled_rejection`                                                       | fatal                                                      | `err`                                                     |
| `metrics`                                                                                                         | info                                                       | `counters`, `gauges`, `histograms` (아래)                 |

`requestId`는 `X-Request-Id` 요청 헤더가 `[A-Za-z0-9_=-]{1,255}`이면 그 값을 쓰고, 아니면 UUID를 만든다. 모든 응답이 같은 값을 `X-Request-Id`로 돌려준다.

아직 pino를 거치지 않는 줄이 둘 있다. `csp-violation`(`lib/cspReport.ts`)과 `refresh.grace`(`routes/auth.ts`)는 `console.warn`으로 JSON 한 줄을 쓰며 `level`과 `time`이 없다. 해당 파일을 소유한 변경에서 `logger`로 옮긴다.

### 지표

프로세스 메모리에만 있고 조회 경로는 없다. `METRICS_LOG_INTERVAL_MS`(기본 60초, `0`이면 끔)마다 `metrics` 로그 한 줄로 내보낸다. 키는 `이름{라벨=값,…}`이며 라벨은 오류 코드·이벤트 이름 같은 유한한 값만 쓴다. 시리즈는 500개까지만 만들고 넘치면 `metrics.dropped_series`로 센다.

| 이름                                            | 종류      | 의미                                                                                                                                  |
| ----------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `socket.connections`                            | gauge     | 지금 연결된 소켓 수                                                                                                                   |
| `socket.connects`, `socket.disconnects{reason}` | counter   | 누적 연결, 끊김(Socket.IO 끊김 사유별)                                                                                                |
| `socket.event_duration{event}`                  | histogram | `message:send`, `sync:heads`, `auth:refresh`의 처리 지연(ms, ack까지). `count`, `sumMs`, `maxMs`(직전 기록 이후 최대), 누적 `buckets` |
| `socket.acks{event,outcome}`                    | counter   | ack 결과. `outcome`은 `ok` 또는 오류 코드                                                                                             |
| `auth.failures{source,code}`                    | counter   | 인증 실패. `source`는 `http`(401 응답, `code`는 응답 코드), `socket_handshake`, `socket`(ack `INVALID_SESSION`)                       |
| `http.request_duration{route}`                  | histogram | 라우트 패턴별 HTTP 처리 지연(ms)                                                                                                      |

지표나 로그를 새로 추가하는 쪽(예: E3 Core Web Vitals 수집)은 `src/lib/logger.ts`의 `logger`와 `src/lib/metrics.ts`의 `metrics.increment(name, labels?)`, `metrics.observe(name, ms, labels?)`, `metrics.gauge(name, read)`만 쓰면 `metrics` 로그 줄에 자동으로 실린다. 수집 경로도 위 개인정보 규칙을 따르고, 라벨에는 URL, 사용자 id, 자유 텍스트를 넣지 않는다.

### 정상 종료

`SIGTERM`/`SIGINT`를 받으면 `src/server.ts`가 다음 순서로 멈춘다. 종료 코드는 정상 `0`, 시간 초과로 연결을 끊었으면 `1`이다.

1. `/api/ready`가 `503 shutting_down`으로 바뀌고, 정리·지표 타이머가 멈춘다.
2. Socket.IO가 모든 소켓을 닫고(클라이언트에는 `transport close`로 보여 자동 재연결한다) HTTP 서버가 새 연결을 받지 않는다. 처리 중인 HTTP 요청은 끝까지 응답한다.
3. 이미 시작한 소켓 이벤트(저장 중인 메시지)가 끝날 때까지 기다린다.
4. Prisma 연결을 닫는다.

2~3이 `SHUTDOWN_TIMEOUT_MS`(기본 10초)를 넘으면 남은 연결을 끊고 `shutdown.forced`를 남긴다. 처리되지 않은 예외(`uncaughtException`, `unhandledRejection`)는 `fatal`로 기록한 뒤 같은 절차로 종료하고 `1`로 끝난다. Windows는 프로세스에 `SIGTERM`을 보낼 수 없으므로 `Ctrl+C`(`SIGINT`)로 같은 경로를 확인한다.

## Lighthouse

검사 대상은 `/login`, `/rooms`, `/rooms/lhci-demo-room`이다. 모바일 390×844, RTT 150ms, 처리량 1638Kbps, CPU 4배 지연으로 측정한다. 성능과 접근성 점수는 각각 `0.9` 이상이어야 한다. 보고서 JSON과 HTML은 `../.research/lhci`에 저장된다.

1. `corepack pnpm build`와 `corepack pnpm --filter @repo/api db:seed`를 실행한다.
2. API를 http://localhost:3000 에 켜 둔다. 5173 포트를 쓰는 웹 개발 서버는 끈다.
3. `corepack pnpm lhci`를 실행한다. Lighthouse가 웹 프로덕션 프리뷰를 5173에서 띄우고, 고정된 Puppeteer Chromium을 사용한다.

프로덕션 빌드(`dist/.vite/manifest.json`)에서 측정한 초기 JS gzip 크기는 아래와 같다. 초기 JS 합계는 200KB 미만이다.

| 구간                                    | gzip     |
| --------------------------------------- | -------- |
| 로그인 경로의 정적 import               | 96,654B  |
| 목록 경로                               | 100,132B |
| 채팅 경로의 동적 모듈까지               | 133,961B |
| 로그인 진입점에서 분리된 Socket.IO 청크 | 12,978B  |

웹을 빌드한 뒤 `node scripts/measure-bundle.mjs`로 같은 기준으로 다시 잴 수 있다.
