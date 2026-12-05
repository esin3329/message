# API contract

Base URL: `http://localhost:3000` (또는 웹 개발 서버 `http://localhost:5173`의 `/api`·`/socket.io` 프록시); JSON errors use `{ "error": { "code", "message" } }`. Authenticated REST requests use `Authorization: Bearer <access JWT>`.

| Method and path                                                      | Body/query                                                          | Result                                                                                                                                                    |
| -------------------------------------------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/auth/register`                                            | `{ username, password }`                                            | `201 { user }`; normalized username; duplicate `409`                                                                                                      |
| `POST /api/auth/login`                                               | `{ username, password }`                                            | `200 { accessToken, expiresAt, user }`; refresh cookie is HttpOnly only                                                                                   |
| `POST /api/auth/refresh`                                             | refresh cookie                                                      | rotates the refresh session; `200 { accessToken, expiresAt }` + `Set-Cookie`; reuse inside the 120 s grace window is answered, see below                  |
| `POST /api/auth/logout`                                              | refresh cookie                                                      | revokes session and closes its sockets; `204`                                                                                                             |
| `GET /api/auth/me`                                                   | Bearer access JWT                                                   | `200 { user }`                                                                                                                                            |
| `GET /api/rooms?scope&sort&q&cursor&limit`                           | Bearer                                                              | keyset page `{ rooms: RoomEntry[], nextCursor }` (C2), see below                                                                                          |
| `POST /api/rooms`                                                    | `{ name }`; Bearer                                                  | `201 room`; creator joins atomically as owner (C3)                                                                                                        |
| `GET /api/rooms/:id`                                                 | Bearer                                                              | `200 RoomDetail` (C1) or `404 ROOM_NOT_FOUND`                                                                                                             |
| `PATCH /api/rooms/:id`                                               | `{ name }`; Bearer                                                  | owner only; `200 RoomDetail`, non-owner `403 ROOM_OWNER_ONLY` (C3)                                                                                        |
| `DELETE /api/rooms/:id`                                              | Bearer                                                              | owner only; soft delete `204`, non-owner `403 ROOM_OWNER_ONLY` (C3)                                                                                       |
| `POST /api/rooms/:id/members/me`                                     | Bearer                                                              | idempotent self-join, `201 { roomId, userId, joined, memberCount }`                                                                                       |
| `DELETE /api/rooms/:id/members/me`                                   | Bearer                                                              | idempotent self-leave `204`; ownership passes to the oldest remaining member (C3)                                                                         |
| `PUT /api/rooms/:id/read`                                            | `{ messageId }`; Bearer                                             | `200 { lastReadMessageId, lastReadSeq }`; monotonic — a stale messageId keeps the position (C4)                                                           |
| `GET /api/rooms/:id/messages?cursor=<id>`                            | Bearer                                                              | joined users only; 30 newest-first messages and `nextCursor` (messages carry `seq`)                                                                       |
| `POST /api/csp-report`                                               | `application/csp-report` 또는 `application/reports+json`, 16KB 이하 | `204`; 인증 없음; 로그에는 허용 목록의 directive와 차단 리소스·문서의 분류(앱/외부/확장/기타 등)만 남기고 URI·호스트·경로는 남기지 않음. 주소별 분당 60건 |
| `GET /api/rooms/:id/messages?afterSeq=<n>\|beforeSeq=<n>\|limit=<n>` | Bearer                                                              | joined users only; sequence window `{ messages (seq ascending), hasMore }`, see below                                                                     |

방 목록 응답은 배열에서 `{ rooms, nextCursor }`로 변경했다. 마지막 페이지의 `nextCursor`는 `null`이다.

- `scope=all`이 기본값이다. `mine`은 가입한 방, `discover`는 가입하지 않은 공개 방을 반환한다.
- `sort=active`는 활동 시각(`lastMessageAt ?? createdAt`), `sort=new`는 생성 시각 순이다. 둘 다 시각과 방 ID의 내림차순을 사용한다. 커서는 해당 정렬에 발급된 불투명 문자열이며 잘못된 값은 `400 INVALID_CURSOR`다.
- `limit`은 1–100이며 기본값은 30이다. 선택적인 `q`는 공백을 제거한 뒤 1–80자여야 한다. 이름 부분 검색은 SQLite LIKE의 대소문자 규칙을 따르며 `%`, `_`, 백슬래시는 리터럴로 검색한다.

`RoomDetail`은 `{ id, name, createdAt, memberCount, isMember, role, createdBy, lastMessageAt, unreadCount, lastReadMessageId, lastReadSeq }`다. `role`은 `"owner" | "member" | null`, `createdBy`는 `{ id, username } | null`이다. 방 이름은 중복을 허용하며 만든 사람과 참여 인원으로 방을 구별할 수 있다. 소유권을 넘겨도 만든 사람 정보는 유지된다.

`RoomEntry`는 상세 필드에 최근 메시지 `lastMessage { text, sender: { id, username }, createdAt } | null`을 더한다. 미리보기는 최대 80자이며 가입한 방에만 제공한다. 미가입자는 `role`, 읽음 위치 및 미리보기가 `null`이고 `unreadCount`가 0이다. 안 읽음 수는 읽음 순번보다 뒤에 있는 다른 사용자의 메시지만 세며 99로 제한한다. 읽음 위치가 없으면 처음부터 센다. 해당 방의 메시지만 읽음 위치로 지정할 수 있고, 현재와 같거나 앞선 위치를 보내면 저장된 위치를 반환한다.

마지막 멤버가 나가면 방은 빈 공개 방으로 남고, 다음 가입자가 소유자가 된다. 소유권 이전 순서는 `joinedAt`과 `userId` 오름차순이다. 삭제는 메시지와 멤버 행을 보존한다. 삭제된 방은 목록과 소켓 방별 순번에서 제외되며, 상세·가입·이력·읽음 변경은 `404 ROOM_NOT_FOUND`를 반환한다.

## 인증 토큰

- 액세스 JWT 15분. `login`/`refresh` 응답의 `expiresAt`(ISO 8601, 초 단위)은 그 만료 시각이다. 클라이언트는 이 값으로 갱신 시점을 계산한다.
- refresh 토큰 7일, `HttpOnly`, `SameSite=Strict`, `path=/api/auth`, `Secure`는 `COOKIE_SECURE`(기본 `true`). 한 번 쓰면 회전한다.
- **유예 구간(120초).** 회전된 토큰 R1을 120초 안에 다시 보내면(여러 탭의 동시 refresh, 응답 유실 뒤 재시도) 계열을 폐기하지 않고 **같은 후속 refresh 쿠키 R2**와 후속 세션의 새 액세스 토큰을 돌려준다. R2는 `HMAC-SHA256(REFRESH_DERIVE_KEY, R1 ‖ familyId)`로 결정적으로 파생하며 DB에는 해시만 저장한다. 체인의 어느 위치(R2 제시 → R3)에도 같은 규칙이 적용된다.
- 계열 전체를 폐기하는 경우: 유예 밖(121초 이후) 재사용, 두 단계 이전 토큰, 토큰당 유예 재사용 6회째, 유예가 연속 3회 회전에 걸쳐 쓰임. 폐기·로그아웃된 계열의 토큰은 유예 판정보다 먼저 거부된다. 폐기되면 그 계열의 소켓을 끊고 쿠키를 지운다.
- **REST 세션 확인(E2).** 인증 REST는 세션 행을 최대 30초 캐시한다(조회를 시작한 시각부터 센다). 이 프로세스가 결정한 폐기(로그아웃, refresh 재사용)와 세션 만료는 다음 요청부터 즉시 `401`이다. 예외: 프로세스 밖(다른 인스턴스, 수동 SQL)에서 쓴 폐기는 최대 30초 뒤에 반영된다. 조회가 30초 이상 걸리면 `503 SERVICE_UNAVAILABLE`, 조회 DB 오류는 `500`이며, 어느 쪽도 요청을 허용하지 않는다. 소켓은 이 캐시를 쓰지 않는다.
- 유예 경로는 `refresh.grace` JSON 로그(고정 이벤트와 서버가 만든 요청 id만)와 `auth.refresh_grace` 횟수 지표를 남긴다. IP, User-Agent, 세션 계열 id는 기록하지 않는다.

## 오류 코드

| 코드                     | HTTP / 위치            | 의미                                                                                 | 클라이언트 동작                                           |
| ------------------------ | ---------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| `INVALID_INPUT`          | 400, 소켓 ack          | 입력 형식 오류                                                                       | 입력 수정                                                 |
| `INVALID_CURSOR`         | 400                    | 메시지·방 목록 커서가 올바르지 않음                                                  | 처음부터 다시 조회                                        |
| `UNAUTHENTICATED`        | 401                    | 액세스 토큰 없음·만료·세션 폐기(프로세스 밖 폐기는 최대 30초 뒤)                     | refresh 후 원 요청 1회 재시도                             |
| `INVALID_CREDENTIALS`    | 401                    | 로그인 실패                                                                          | 입력 수정                                                 |
| `INVALID_SESSION`        | 401(refresh), 소켓 ack | refresh 쿠키 없음·모르는 토큰·만료. 소켓에서는 세션 만료·폐기, 재인증 토큰 불일치 등 | **인증 거부**: 세션 종료, `/login?reason=expired`         |
| `SESSION_REUSED`         | 401(refresh)           | 유예 밖 재사용, 두 단계 이전 토큰, 유예 상한 초과, 폐기된 계열                       | **인증 거부**: 세션 종료, `/login?reason=expired`         |
| `ORIGIN_REJECTED`        | 403(refresh, logout)   | 요청 출처가 허용 목록에 없거나 판정할 수 없음(아래 "출처 검증")                      | **인증 거부**: 세션 종료, `/login?reason=expired`         |
| `CLIENT_ID_CONFLICT`     | 소켓 ack               | 같은 `clientId`가 이미 다른 방·다른 내용으로 저장되어 있음                           | 자동 재시도 없이 실패로 두고, 새 `clientId`로 다시 보내기 |
| `PAYLOAD_TOO_LARGE`      | 413                    | `/api/csp-report` 본문이 16KB 초과                                                   | -                                                         |
| `UNSUPPORTED_MEDIA_TYPE` | 415                    | `/api/csp-report`의 지원하지 않는 Content-Type                                       | -                                                         |
| `ROOM_NOT_FOUND`         | 404, 소켓 ack          | 존재하지 않거나 삭제된 방                                                            | 안내하고 현재 화면 유지(방 화면은 목록 링크 제공)         |
| `ROOM_FORBIDDEN`         | 403, 소켓 ack          | 방 참여자가 아님                                                                     | 참여 안내                                                 |
| `ROOM_OWNER_ONLY`        | 403                    | 방의 현재 소유자가 아님                                                              | 소유자 메뉴 확인                                          |
| `USERNAME_TAKEN`         | 409                    | 사용 중인 사용자명                                                                   | 입력 수정                                                 |
| `RATE_LIMITED`           | 429, 소켓 ack          | 제한 초과. HTTP는 `Retry-After`(초), 소켓은 `retryAfterMs`                           | 남은 시간 안내 후 대기, 소켓 전송은 큐에서 자동 재시도    |
| `SESSION_SETUP_PENDING`  | 소켓 ack               | 연결 직후 방 가입이 끝나기 전. 연결은 유지된다.                                      | `session:ready` 이후 전송·동기화·재인증 다시 시도         |
| `SERVICE_UNAVAILABLE`    | 503                    | 인증 REST의 세션 조회가 30초 안에 안 끝남(`Retry-After: 5`), 서버 종료 중            | 잠시 후 같은 요청 재시도(세션 종료 아님)                  |
| `INTERNAL_ERROR`         | 500, 소켓 ack          | 서버 오류(세션 조회 DB 오류 포함)                                                    | 사용자에게 다시 시도 안내                                 |

클라이언트는 `error.code`로 분기하고 `error.message`는 서버 로그와 디버깅용으로만 쓴다. 화면에 보이는 문구는 클라이언트가 코드마다 한국어로 따로 정한다(`errorMessages.ts`). 네트워크 오류(`fetch`의 `TypeError`)와 타임아웃은 코드가 없으므로 클라이언트가 `NETWORK_ERROR`·`TIMEOUT`으로 구분해 안내한다. 방 참여 실패는 현재 화면에서 `role="alert"`로 알리고, 이력 조회 오류는 "다시 시도"를 제공한다.

refresh 실패는 클라이언트가 두 종류로 나눈다. `401`·`403`(`INVALID_SESSION`, `SESSION_REUSED`, `ORIGIN_REJECTED`)은 **인증 거부**로 세션을 끝낸다. 네트워크 오류, 타임아웃(8초), `5xx`, `429`는 **재시도 가능**으로 로그인 상태를 유지하고 0.5·2·4·8·16·32초(±20% 지터, 첫 요청 시각 + 115초 안에서 종료) 간격으로 다시 시도한다. 그래도 실패하면 현재 화면 위 재로그인 대화상자를 띄우며 보낼 큐와 입력 내용은 유지한다.

## 출처 검증 (D3)

쿠키를 읽는 `POST /api/auth/refresh`와 `POST /api/auth/logout`은 `SameSite=Strict`에 더해 요청 헤더로 출처를 확인한다. 검사는 속도 제한보다 먼저 실행되어, 거부된 요청은 세션도 refresh 예산도 건드리지 않는다. `login`, `register`와 Bearer로 인증하는 경로에는 적용하지 않는다. 판정은 위에서부터 처음 맞는 규칙 하나로 끝난다.

1. `Origin`이 있고 `null`이 아니면 `CORS_ORIGINS`(스킴·호스트·포트 정확 일치)에 있을 때만 허용한다. `Sec-Fetch-Site`는 보지 않는다. 이 규칙은 **요청을 처리해도 되는 출처인지**만 가리며, 그 출처에서 브라우저가 쿠키를 실어 보내 주는지는 아래 "쿠키 인증 지원 범위"가 따로 정한다.
2. `Origin: null`은 거부한다.
3. `Origin`이 없으면 `Sec-Fetch-Site: same-origin`일 때만 허용한다. `same-site`, `cross-site`, `none`은 거부한다.
4. 두 헤더가 모두 없으면 거부한다(fail-closed).

거부는 `403 ORIGIN_REJECTED`다. 브라우저는 이 경로로 가는 `fetch` POST에 `Origin`을 붙이고, 개발·미리보기 프록시(`vite`의 `/api`)는 헤더를 그대로 전달한다. `http://localhost:5173`만 허용 목록에 있으면 `http://127.0.0.1:5173`에서 온 요청은 거부된다. 브라우저가 아닌 클라이언트(curl, 스크립트)가 이 두 경로를 부르려면 허용된 `Origin` 헤더를 직접 보내야 한다.

### 쿠키 인증 지원 범위

출처 가드를 통과하는 것(허용 목록)과 refresh 쿠키 인증이 동작하는 것은 별개다. refresh 쿠키는 `SameSite=Strict`, `HttpOnly`, `Path=/api/auth`, `Domain` 없음(API 호스트 전용)이고 운영(`COOKIE_SECURE=true`)에서는 `Secure`다. `SameSite=Strict` 쿠키는 **same-site 요청**에만 실리므로 제품이 지원하는 구성은 아래 둘뿐이다. 쿠키 정책과 출처 가드는 두 구성 모두에서 그대로 유지하며 완화하지 않는다.

| 구성                                         | 조건                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 동작                                                                                                                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 같은 출처(리버스 프록시, 개발 `vite` 프록시) | 웹과 API가 스킴·호스트·포트까지 같은 출처로 보이고 프록시가 `/api`와 `/socket.io`를 전달한다. `VITE_API_ORIGIN`은 비운다. `CORS_ORIGINS`에는 그 웹 출처(예: `https://moa.example.com`, 개발 `http://localhost:5173`) 하나를 정확히 적는다. 운영은 HTTPS와 `COOKIE_SECURE=true`.                                                                                                                                                                                                                                                                                          | 브라우저가 `Origin: <웹 출처>`, `Sec-Fetch-Site: same-origin`과 쿠키를 보낸다. CORS 협상이 필요 없다.                                                         |
| 출처는 다르지만 같은 사이트(분리 배포)       | 웹과 API의 **스킴이 같고** 등록 가능한 도메인이 같다(예: `https://app.example.com` ↔ `https://api.example.com`). 포트는 사이트 판정에 쓰이지 않아 개발의 `http://localhost:5173` ↔ `http://localhost:3000`도 해당한다. 웹 빌드의 `VITE_API_ORIGIN`에 API 출처를 적고(CSP `connect-src`에도 반영된다), API의 `CORS_ORIGINS`에 **웹 출처**를 정확히 적는다. 서버는 `credentials: true`로 CORS 응답하고 클라이언트는 `credentials: "include"`로 요청한다(이미 그렇게 구현됨). 운영은 양쪽 HTTPS와 `COOKIE_SECURE=true`이고, `http`와 `https`가 섞이면 같은 사이트가 아니다. | 브라우저가 `Origin: <웹 출처>`, `Sec-Fetch-Site: same-site`와 쿠키를 보낸다. `Origin`이 허용 목록에 있으므로 가드를 통과하고, 응답은 CORS 헤더로 웹이 읽는다. |

**지원 범위 밖: 등록 가능한 도메인이 다른 사이트.** 웹과 API가 서로 다른 사이트(예: `https://moa.example` ↔ `https://api.other.example`, 또는 `http://127.0.0.1:5173` ↔ `http://localhost:3000`)이면 `CORS_ORIGINS`에 웹 출처를 넣어도 쿠키 인증은 지원하지 않는다. 가드는 `Origin`이 허용 목록에 있으므로 통과시키지만, 브라우저가 `SameSite=Strict` 쿠키를 cross-site 요청에 싣지 않아 `refresh`는 쿠키 없이 `401 INVALID_SESSION`이 되고 세션이 복원되지 않는다. 허용 목록은 이를 우회하는 수단이 아니며, 이 경우를 지원하려면 `SameSite=None`과 별도 CSRF 토큰이 필요한 다른 설계를 새로 정해야 한다(현재 범위 밖).

임시 DB와 임의의 빈 포트에서 Chromium으로 확인했다: 같은 출처 프록시(`Sec-Fetch-Site: same-origin`)와 분리 출처(`localhost:A` ↔ `localhost:B`, `same-site`)에서는 새로고침 시 `refresh 200`, 로그아웃 `204`이고, `127.0.0.1` 웹 ↔ `localhost` API(`cross-site`, 허용 목록에는 포함)에서는 `refresh 401`(쿠키 없음)이다.

## 로그인 응답 시간 (D2)

없는 사용자명으로 로그인해도 고정 더미 해시에 대해 같은 argon2 검증을 한 번 실행하므로, 존재 여부가 응답 시간으로 드러나지 않는다. 같은 동시성 상한(2건 FIFO)과 `username:IP`·계정별 실패 제한이 그대로 적용된다. 가입 API의 `409 USERNAME_TAKEN`으로 사용자명 존재가 드러나는 것은 기획상 감수한다.

## 제한값

| 대상                           | 제한                                                                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| 입력                           | username 3–32 ASCII letters/digits/underscore/hyphen; password 12–128 chars; room name 1–80; message 1–4000         |
| `message:send`                 | 사용자별 토큰 버킷: 용량(버스트) 10, 초당 5개 보충. 비면 ack `RATE_LIMITED` + `retryAfterMs`(최대 200ms)            |
| `POST /api/rooms`              | 사용자별 시간당 10건                                                                                                |
| `POST /api/auth/register`      | 주소(IP)별 시간당 5건                                                                                               |
| `POST /api/auth/refresh`       | 세션 계열별 분당 10건(쿠키 없음/미상은 주소별)                                                                      |
| `POST /api/auth/login`         | `username:IP`별 분당 5건 + 계정별 15분 20회 실패 뒤 지연(1초부터 2배, 최대 15분; 지연 중에는 올바른 비밀번호도 429) |
| argon2 연산                    | 동시 2건(FIFO 대기)                                                                                                 |
| 메시지 조회 페이지             | 기본 30건(`cursor`), 시퀀스 윈도우는 `limit` 1–100(기본 100)                                                        |
| 방 목록 페이지                 | `limit` 1–100(기본 30), 키셋 커서, `q` 최대 80자                                                                    |
| 멱등 키(`MessageSendKey`) 보존 | 7일(시작 시와 1시간마다 정리)                                                                                       |

모든 `429`에 `Retry-After`(초)가 붙고 CORS가 이를 노출한다. 서버가 리버스 프록시 뒤에 있으면 "주소"는 프록시 주소다(신뢰 프록시 헤더 해석은 아직 없다). 제한 저장소는 프로세스 메모리다.

## 메시지 순번과 조회

`Room.lastSeq`와 `Message.seq`(방 안에서 1부터 증가, 저장 트랜잭션에서 부여)가 모든 메시지 응답과 이벤트의 `seq` 필드다. 기존 메시지는 마이그레이션에서 방별 `(createdAt, id)` 순서로 채워졌다.

`GET /api/rooms/:id/messages`는 쿼리에 따라 두 형식이다.

- 쿼리 없음 또는 `cursor`: `{ messages (createdAt 내림차순), nextCursor }`, 30건.
- `afterSeq`·`beforeSeq`·`limit` 중 하나라도 있으면 `{ messages (seq 오름차순), hasMore }`. `afterSeq=n`은 `n`보다 큰 가장 오래된 `limit`건, `beforeSeq=n`은 `n`보다 작은 최신 `limit`건, `limit`만 주면 최신 `limit`건. `afterSeq`와 `beforeSeq`를 함께 주거나 `cursor`와 섞으면 400 `INVALID_INPUT`. 방 멤버만 조회할 수 있다(403/404 규칙 동일).

## 계정 삭제와 메시지 보존(C5)

계정 삭제 엔드포인트는 아직 없다. 사용자 행이 삭제되어도 그 사용자가 쓴 메시지는 지워지지 않는다. 정책은 **대화 보존 우선**이며, `Message.senderId`는 nullable이고 `onDelete: SetNull`이다(방을 지울 때만 메시지가 함께 지워진다). 개인정보 삭제 요구는 계정 삭제 기능을 만들 때 별도로 정한다. 메시지 본문까지 지워야 하면 그 기능이 `text`를 비우는 단계를 더해야 한다.

응답 계약은 그대로다. 작성자가 삭제된 메시지의 `senderId`와 `sender`는 항상 `senderId: "deleted-user"`, `sender: { id: "deleted-user", username: "탈퇴한 사용자" }`로 나간다(두 메시지 조회 형식과 `room:activity` 미리보기). `deleted-user`는 실제 사용자 ID(cuid)와 겹치지 않고 `탈퇴한 사용자`는 가입할 수 없는 이름(ASCII 한정)이므로 클라이언트는 따로 분기하지 않아도 된다. 안 읽음 수는 삭제된 작성자의 메시지도 센다. `MessageSendKey`는 사용자 행과 연결되지 않으며 7일 뒤 정리 작업이 지운다.

## Socket.IO

핸드셰이크는 `auth: { token }`(액세스 JWT). 서버가 정하는 방은 `user:<id>`, `session:<familyId>`, `conversation:<roomId>`다. CORS·소켓 허용 출처는 `CORS_ORIGINS`.

**제외 방(E1).** `message:new`는 준비 중인 소켓(`pending`), 폐기가 결정된 계열(`revoked`), 만료 버킷이 시작된 소켓(`exp:<버킷>`)을 제외한다. 버킷 번호는 `ceil(만료 시각 / 10초)`이고, 만료 시각은 JWT와 DB 세션 중 더 이른 쪽이다. 버킷 시작부터 제외하므로 만료 타이머가 늦어도 만료된 소켓은 받지 못하며, 실제 만료보다 최대 10초 먼저 제외될 수 있다. 커밋 뒤 버킷 선택, 방 단위 emit, ack는 한 동기 구간에서 처리된다. 이 경계는 단일 프로세스의 in-memory adapter에 의존한다. Redis adapter 도입 시 H1에서 다시 설계한다.

| 이벤트          | 방향            | 페이로드 / ack                                                                                                                                                                                                                                                                                                                                              |
| --------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message:send`  | 클라이언트→서버 | `{ roomId, text, clientId? }` → ack `ChatMessage` 또는 `{ error: { code, message, retryAfterMs? } }`. 저장한 뒤 `message:new`를 방에 보낸다.                                                                                                                                                                                                                |
| `message:new`   | 서버→클라이언트 | `ChatMessage`                                                                                                                                                                                                                                                                                                                                               |
| `sync:heads`    | 클라이언트→서버 | 인자 없음 → ack `{ rooms: [{ roomId, lastSeq }] }`(사용자가 속한 방 전부, 쿼리 1회) 또는 `{ error: { code: "SESSION_SETUP_PENDING" \| "INTERNAL_ERROR", message } }`                                                                                                                                                                                        |
| `session:ready` | 서버→클라이언트 | `{ rooms: [{ roomId, lastSeq }] }`. 방 가입 뒤 읽은 방별 순번을 `pending` 이탈과 같은 동기 구간에 한 번 보낸다 (B2).                                                                                                                                                                                                                                        |
| `auth:refresh`  | 클라이언트→서버 | `{ token }` → ack `{ expiresAt }`(적용된 JWT 만료 시각, ISO 8601). 준비 중이면 `SESSION_SETUP_PENDING`으로 응답하고 연결을 유지한다. 유효한 동일 사용자·동일 계열 토큰 검증에 실패하면 `INVALID_SESSION` 응답 후 연결을 끊는다 (B3).                                                                                                                        |
| `room:created`  | 서버→클라이언트 | `{ roomId, name, createdAt, createdById }`. 방 생성(`POST /api/rooms`, F3). **인증된 모든 소켓**(준비 중·폐기 결정 소켓 제외)에 보낸다. 공개 메타데이터만 싣는다.                                                                                                                                                                                           |
| `room:activity` | 서버→클라이언트 | `{ roomId, lastMessageAt, lastMessage }`. 메시지가 저장될 때 `message:new`와 같은 동기 구간에서 보낸다(F3). **멤버**(`conversation:<roomId>`)는 `lastMessage { text(80자까지), sender: { id, username }, createdAt }`를 받고, **그 밖의 모든 소켓**은 보낸 사람 정보 없이 `lastMessage: null`만 받는다. 멱등 재전송도 원래 `lastMessageAt`으로 다시 알린다. |
| `room:updated`  | 서버→클라이언트 | `{ roomId, name }`. 방 이름 변경(C3). F3부터 **인증된 모든 소켓**에 보낸다(방 이름은 공개 정보).                                                                                                                                                                                                                                                            |
| `room:deleted`  | 서버→클라이언트 | `{ roomId }`. 방 삭제(C3). F3부터 **인증된 모든 소켓**에 보낸 뒤, 멤버 소켓들은 `conversation:<roomId>` 방에서 나간다.                                                                                                                                                                                                                                      |
| `member:joined` | 서버→클라이언트 | `{ roomId, userId?, memberCount }`. 첫 가입에만(C3). **멤버**는 `userId`를 받고, 그 밖의 소켓은 `userId` 없이 `memberCount`만 받는다(F3). 가입자 소켓은 먼저 멤버 방에 들어가므로 멤버 형식을 한 번만 받는다.                                                                                                                                               |
| `member:left`   | 서버→클라이언트 | `{ roomId, userId?, memberCount }`. 나가기(C3). 수신 규칙은 `member:joined`와 같다. 나가는 사용자의 소켓도 방을 떠나기 전에 멤버 형식을 받는다.                                                                                                                                                                                                             |

`ChatMessage`: `{ id, roomId, senderId, text, seq, createdAt, sender: { id, username }, clientId? }`. `clientId`는 `message:send` ack와 `message:new`에만 실린다.

`message:send`는 저장 트랜잭션의 한 쿼리에서 세션, 방, 멤버십을 확인한다. 존재하지 않거나 삭제된 방에는 `ROOM_NOT_FOUND`, 활성 방의 비멤버에게는 `ROOM_FORBIDDEN`을 응답한다.

**방 목록 알림(F3).** 방 목록 화면은 다섯 알림(`room:created`, `room:updated`, `room:deleted`, `room:activity`, `member:*`)으로 캐시를 갱신한다. 공개 메타데이터(생성, 이름, 삭제, 멤버 수, 마지막 활동 시각)는 모든 인증된 소켓에, **메시지 본문 미리보기와 멤버 신원은 방 멤버에게만** 간다. 방·목록·멤버 알림(`room:created`, `room:updated`, `room:deleted`, `room:activity`, `member:*`)은 멤버용 복사본과 공개 복사본 모두 `message:new`와 **같은 제외 집합**(준비 중 `pending`, 폐기가 결정된 `revoked`, 시작된 만료 버킷 `exp:<버킷>`)을 적용한다. 따라서 이 소켓들은 어떤 알림도 받지 못한다. REST 요청이 보내는 알림도 같은 동기 구간에서 제외 집합을 계산한다. 알림을 놓쳤을 수 있으므로(끊김, 준비 전) 클라이언트는 재연결 뒤 `session:ready`에서, 탭 포커스를 되찾을 때, 뒤로 가기 캐시에서 복원될 때(`pageshow`) 목록을 다시 조회한다. 알림에는 안 읽음 수가 없다. 클라이언트는 `room:activity`로 로컬 값을 올리고(자기 메시지와 이미 반영한 활동 시각 이하는 제외) 다음 조회에서 서버 값으로 바로잡는다.

**멱등 전송.** `clientId`(UUID, 아니면 `INVALID_INPUT`)가 있으면 같은 `(senderId, clientId)`를 7일 동안 같은 메시지 행으로 수렴시킨다. 같은 요청(같은 방, 같은 내용)의 두 번째 전송은 새 행을 만들지 않고 기존 행으로 ack하며 그 행을 **저장된 방**으로 다시 브로드캐스트한다. 같은 `clientId`를 다른 방이나 다른 내용으로 보내면 저장·브로드캐스트·`lastSeq` 증가 없이 ack `CLIENT_ID_CONFLICT`다. `clientId`가 없는 전송도 허용한다(하위 호환). 브로드캐스트에서 예외가 나도 ack는 보내고 서버 로그에 남긴다.

**수신 누락 복구(B2).** 연결마다 `session:ready`를 받은 뒤 증분 조회를 시작한다. 늦게 방을 열거나 초기 이력이 늦게 도착해도 그 연결에서 받은 방별 `lastSeq`를 사용한다. 조회 중 받은 `message:new`는 버퍼에 모으고 조회 결과와 `seq`로 합쳐 한 번씩 반영한다. 병합 뒤 드러난 공백은 추가 조회한다. 연결되어 있고 문서가 보이는 동안 `sync:heads`를 30초마다 보내므로 이어지는 실시간 메시지가 없는 경우에도 누락을 찾는다. 탭이 다시 보일 때와 연결·재연결 직후에도 한 번 보낸다.

조회 방향은 캐시의 마지막 순번 L과 `session:ready` 또는 `sync:heads`에서 받은 스냅샷 H의 차이 G = H − L로 정한다. 정방향 조회는 H에서 자르지 않는다.

| 공백 크기  | 요청 수                  | 동작                                                                                                                                                                               |
| ---------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0~100건    | 정방향 1회               | `afterSeq=L&limit=100`으로 조회한다.                                                                                                                                               |
| 101~500건  | 정방향 `ceil(G / 100)`회 | `afterSeq=L`부터 100건씩 `hasMore`가 거짓일 때까지 조회한다. 조회 중 저장된 메시지가 추가 페이지에 포함될 수 있다.                                                                 |
| 501건 이상 | 역방향 5회               | `limit=100`으로 최신 100건을 받고 `beforeSeq`로 네 페이지를 이어 받는다. 기존 캐시를 유지하고 L과 새로 받은 가장 오래된 순번 사이에 “여기 사이에 메시지가 더 있습니다”를 표시한다. |

경계까지 스크롤하면 경계 바로 위 순번을 `beforeSeq`로 넘겨 100건씩 가져온다. L+1에 닿으면 경계를 제거한다.

**연결 수명.** 액세스 토큰이 만료되기 전에 클라이언트는 refresh로 새 토큰을 받고 `auth:refresh`로 **연결을 유지한 채** 재인증한다(B3). 서버는 세션 ID, 만료 시각, 만료 버킷과 타이머를 함께 바꾼다. 더 이른 만료 시각을 가진 토큰의 처리가 뒤늦게 끝나면 현재 토큰을 유지하고 현재 만료 시각을 응답한다. 서버는 갱신 없이 만료에 도달한 소켓이나 계열의 절대 만료에 도달한 소켓을 끊는다. 로그아웃·계열 폐기는 `session:<familyId>`의 소켓을 즉시 수신 대상에서 제외하고 폐기를 기록한 뒤 끊는다. 핸드셰이크가 `unauthorized`로 거부되면 refresh 후 새 토큰으로 다시 연결한다.

클라이언트는 HTTP 갱신이 성공하면 다음 핸드셰이크에 사용할 토큰을 즉시 교체한다. `auth:refresh`에 `SESSION_SETUP_PENDING`이 오면 `session:ready` 뒤 한 번 다시 보낸다. 다른 오류나 ack 타임아웃에는 최신 토큰으로 새 핸드셰이크를 시도한다.

## 응답 헤더

모든 API 응답(성공·오류)에 `Reporting-Endpoints: csp-endpoint="/api/csp-report"`와 함께 `Strict-Transport-Security: max-age=<HSTS_MAX_AGE>`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: cross-origin`, `X-Frame-Options: DENY`, CSP(`default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; report-uri /api/csp-report; report-to csp-endpoint`)가 붙는다. `CSP_MODE=report-only`(기본)에서는 `Content-Security-Policy: frame-ancestors 'none'`(브라우저가 Report-Only의 `frame-ancestors`를 무시하므로 별도 강제)과 `Content-Security-Policy-Report-Only`(나머지 지시어)를 보내고, `enforce`에서는 `Content-Security-Policy` 하나로 합친다. 웹 문서의 헤더는 웹 빌드가 `dist/_headers`와 `dist/security-headers.json`으로 만든다(README 참고).
