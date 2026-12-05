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

개발 중에는 `localhost`를 쓴다. 웹 개발 서버(`dev`, `preview`)가 `/api`와 `/socket.io`를 API로 프록시하므로 브라우저는 http://localhost:5173 한 출처만 본다. 웹을 API와 다른 출처에 배포하려면 빌드 때 `VITE_API_ORIGIN`(예: `https://api.example.com`)을 주고 API의 `CORS_ORIGINS`에 웹 출처를 넣는다. API 상태는 http://localhost:3000/api/health 에서 확인한다.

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

| 변수            | 기본값                  | 설명                                                          |
| --------------- | ----------------------- | ------------------------------------------------------------- |
| `CORS_ORIGINS`  | `http://localhost:5173` | CORS와 Socket.IO가 허용하는 출처 목록(쉼표 구분, 정확히 일치) |
| `COOKIE_SECURE` | `true`                  | HTTPS가 아닌 `localhost` 외 호스트에서는 `false`              |
| `CSP_MODE`      | `report-only`           | 웹 문서 CSP 적용 방식(`report-only` 또는 `enforce`)           |
| `HSTS_MAX_AGE`  | `31536000`              | `Strict-Transport-Security` max-age(초)                       |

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

`apps/e2e`의 Playwright 시나리오는 임시 SQLite(`os.tmpdir()/moa-e2e-<uuid>`)와 API(3100), 웹 프리뷰(5273)를 직접 띄워 두 브라우저 컨텍스트로 돈다. 개발 중인 `dev.db`와 3000/5173 서버는 건드리지 않는다. 웹은 `CSP_MODE=enforce`로 빌드해 CSP 위반이 실제로 차단되는 상태에서 검증한다. 가입은 실행당 5건(가입 한도)에 맞춰 계정을 나눠 쓴다. 공유 계정 5건을 가입한 뒤 API를 다시 띄워 가입 한도를 새로 받고(메모리 상태라 재시작하면 초기화된다), 가입 시나리오는 그 한도에서 자기 계정을 만든다.

시나리오(`apps/e2e/tests`):

| 파일                    | 확인하는 것                                                                                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onboarding.spec.ts`    | `/login`·`/signup` 주소·제목·자동완성·탭, 가입 폼 입력 중 검증, 실제 가입 → 신규 안내(추천 방·새 방 만들기) → 방 만들기·추천 방 참여, 브라우저의 갱신·로그아웃이 Origin 검증을 통과하는 성공 경로 |
| `conversation.spec.ts`  | 개별 메시지의 작성자·날짜 구분선·5분 안 연속 묶기(Asia/Seoul 고정), 과거 이력 로드 시 메시지 소실·중복·순서, 스크롤 앵커, 입력창·목록의 키보드 포커스 유지                                        |
| `accessibility.spec.ts` | 화면 전환 제목·포커스, 동작 줄이기, 로그인·가입 화면 axe 점검(시스템·라이트·다크), 키보드 이동 순서와 포커스 표시                                                                                 |

**접근성 자동 점검(axe-core)**: WCAG 2.0/2.1/2.2 A·AA와 axe 모범 사례 규칙을 실제 Chromium의 한 시점 DOM·계산된 스타일에 적용한다(대비는 현재 테마 기준). 로그인·가입(오류 상태 포함), 신규 안내가 있는 방 목록, 날짜 구분선·연속 메시지가 있는 방을 점검한다. axe는 DOM 한 장으로 판정되는 항목만 잡는다. 라이브 영역(새 메시지·연결 상태)이 한 번만 자연스럽게 읽히는지, 구분선·연속 메시지가 스크린리더에서 읽기 좋은지, 200% 확대·강제 색상, 실제 휴대폰의 터치 대상 크기는 확인하지 못하므로 NVDA/VoiceOver 수동 점검이 필요하다. 앱이 가진 알려진 위반은 `KnownViolation`으로 규칙·요소를 지정해 두며, 고쳐지면 해당 항목을 지우라고 실패하므로 목록이 낡지 않는다.

**스크롤 앵커**: 같은 작성자의 연속 메시지가 이력 페이지 경계를 가르면 이전 페이지가 붙을 때 읽던 메시지가 약 23px 한 번 이동한다(작성자 이름 줄이 생기기 때문). 0px을 고정하지 않고 실측을 `[scroll-anchor]`로 출력·주석에 남기며, 메시지 소실·중복·순서 어긋남, 48px(메시지 한 줄 높이 미만)를 넘는 이동, 포커스 이탈, 입력 중이던 글의 손실을 회귀로 본다.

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
