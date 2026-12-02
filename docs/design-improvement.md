# 모아 기획·설계 개선안

작성일: 2026-11-25
대상: `app/apps/web`, `app/apps/api`, `app/apps/api/api-spec.md` (커밋 `728e4d2` 기준)
범위: 지금 설계의 결함과 부족한 점을 메우는 일. 장기 로드맵과 시장 동향은 다루지 않는다(별도 연구 과제).
보완: 2026-12-02, 모던 웹 가이드(web.dev, MDN Web Docs) 근거 추가. 관련 항목마다 **모던 웹 근거** 목록을 달고, 가이드 관점에서 빠진 4개 항목(D4, E3, F7, F8)을 더했다. 인용한 문서는 6절에 모았다.

---

## 1. 요약

모아는 작은 범위 안에서 꼼꼼하게 만들어졌다. refresh 토큰 회전과 토큰 계열 폐기, argon2id, 세션 폐기 직후 브로드캐스트 차단, 실시간 메시지와 이력 페이지 병합 정산, 번들 분리와 Lighthouse 기준이 모두 들어 있다. 다만 방어 로직이 **"단일 프로세스, 단일 탭, 끊김 없는 연결"**을 전제로 쌓여 있어서, 실제 사용 환경으로 넘어가면 아래 문제가 드러난다.

1. **여러 탭을 열면 로그아웃될 수 있다.** 탭들이 같은 refresh 쿠키를 동시에 회전하면, 늦은 쪽이 재사용으로 판정되어 계열 전체가 폐기된다.
2. **액세스 토큰이 만료된 뒤 복구할 경로가 없다.** REST의 401과 소켓의 `connect_error`를 받아도 refresh를 다시 시도하지 않는다. 절전이나 백그라운드 탭 이후 화면이 조용히 멈춘다.
3. **메시지 전송이 멱등하지 않다.** 타임아웃 후 다시 보내면 중복이 생기고, 실패한 메시지를 다시 보낼 UX도 없다.
4. **메시지 한 건을 보낼 때마다 DB를 4~5번 읽고, 방 전체 소켓을 조회한다.** 그리고 15분마다 재연결이 일어나 불러온 이력 전체를 다시 받는다.
5. **방은 만들 수만 있다.** 상세 조회, 나가기, 이름 변경, 삭제, 소유자 개념, 안 읽음, 최근 활동 순 정렬이 없다. 방 목록은 페이지 없이 전부 내려준다.
6. **운영 설정이 코드에 고정되어 있다.** origin, API 주소, `dev.db` 경로가 박혀 있고, 테스트도 개발 DB를 그대로 쓴다.
7. **(보완) 모던 웹 가이드의 기본 점검 항목 일부가 비어 있다.** 웹 문서에 CSP가 없고, 성능은 실험실 지표(Lighthouse)로만 보며, SPA 화면 전환의 제목·포커스 관리와 가입 폼의 `new-password` 자동완성이 빠져 있다.

### 우선순위 한눈에 보기

| ID | 항목 | 영역 | 난이도 | 우선순위 |
| --- | --- | --- | --- | --- |
| A1 | 다중 탭 refresh 경합으로 인한 강제 로그아웃 | 인증 | 중 | **P0** |
| A2 | 401과 소켓 인증 실패 시 자동 복구 경로 없음 | 인증·실시간 | 중 | **P0** |
| B1 | 메시지 전송 멱등성과 재전송 UX | 실시간 | 중 | **P0** |
| D1 | 메시지·방 생성·가입·refresh 남용 방지 부재 | 보안 | 하 | **P0** |
| G1 | 설정 하드코딩과 테스트의 개발 DB 공유 | 운영 | 하 | **P0** |
| B2 | 재연결마다 이력 전체를 다시 받음 → 증분 동기화 | 실시간·성능 | 중 | P1 |
| B3 | 토큰 만료 때마다 소켓을 끊는 구조 → 연결 중 재인증 | 실시간 | 중 | P1 |
| E1 | 전송 경로의 중복 DB 조회와 브로드캐스트 비용 | 성능 | 중 | P1 |
| E2 | 인증된 REST 요청마다 세션 조회 | 성능 | 하 | P2 |
| E3 | 실사용자 성능 지표(필드 데이터) 수집 _(보완)_ | 성능 | 하 | P2 |
| C1 | 방 상세 API 부재(방 화면이 전체 목록을 불러옴) | API·UX | 하 | P1 |
| C2 | 방 목록 페이지네이션과 정렬 기준 | API·성능 | 중 | P1 |
| C3 | 방 소유자·나가기·이름 변경·삭제 | 기획·모델 | 중 | P1 |
| C4 | 읽음 위치와 안 읽음 수, 최근 메시지 미리보기 | 기획·모델 | 중 | P1 |
| C5 | 계정 삭제 시 메시지 연쇄 삭제 | 데이터 모델 | 하 | P2 |
| C6 | 만료된 세션 행이 쌓임 | 데이터 모델 | 하 | P1 |
| C7 | SQLite 운영 설정(WAL, busy_timeout) | 성능 | 하 | P1 |
| D2 | 로그인 시간차로 사용자명 존재 여부 노출 | 보안 | 하 | P2 |
| D3 | 쿠키 기반 엔드포인트의 Origin 검증 | 보안 | 하 | P2 |
| D4 | 보안 응답 헤더와 CSP _(보완)_ | 보안 | 하 | P1 |
| F1 | Enter 전송과 한글 IME 조합 처리 | UX | 하 | **P0** |
| F2 | 연결 상태 표시 | UX | 하 | P1 |
| F3 | 방 목록의 이중 진입점과 실시간 갱신 | UX | 하 | P1 |
| F4 | 메시지 날짜 구분선과 연속 메시지 묶기 | UX | 하 | P2 |
| F5 | 오류 피드백(참여 실패, 이력 오류 재시도) | UX | 하 | P1 |
| F6 | 가입 직후 온보딩 | 기획 | 하 | P2 |
| F7 | 접근성: 화면 전환 제목·포커스, 동작 줄이기, 자동 점검 _(보완)_ | 접근성·UX | 하 | P1 |
| F8 | 인증 폼 자동완성과 비밀번호 관리자 호환 _(보완)_ | UX | 하 | P2 |
| G2 | API 명세에 오류 코드·소켓 계약·제한 명시 | 문서 | 하 | P1 |
| G3 | 헬스체크, 로깅, 정상 종료 | 운영 | 하 | P2 |
| G4 | 테스트 공백(웹 핵심 흐름, 다중 탭, 재연결) | 품질 | 중 | P1 |
| H1 | 단일 프로세스 전제 상태의 명시와 분리 지점 | 아키텍처 | 상 | P2 |

_(보완)_ 표시는 모던 웹 가이드 관점에서 이번에 추가한 항목이다. 기존 28개 항목의 ID와 우선순위는 바꾸지 않았다.

우선순위 기준: **P0**은 데이터 손실, 강제 로그아웃, 남용처럼 정상 사용 중에 바로 겪는 결함이고, **P1**은 사용자 수나 데이터가 늘면 드러나는 결함 또는 핵심 기능의 빈칸이다. **P2**는 품질과 확장 준비다.

---

## 2. 현재 구조 정리

| 층 | 구성 | 핵심 동작 |
| --- | --- | --- |
| 인증 | Hono, jose(HS256), argon2id | 액세스 JWT 15분(메모리 보관). refresh 7일(HttpOnly, `SameSite=Strict`, `path=/api/auth`). 한 번 쓰면 회전되고, 재사용이 감지되면 계열(familyId) 전체를 폐기한다. 클라이언트는 14분마다 refresh한다. |
| 실시간 | Socket.IO 4.8, 단일 프로세스 | 핸드셰이크 때 JWT를 검증한다. 연결 뒤 세션을 세 번 재검증하고 `user:`, `session:`, `conversation:` 방에 들어간다. 액세스 토큰이 만료되면 서버가 연결을 끊고, 클라이언트는 즉시 다시 연결한다. |
| 전송 | `message:send` → 트랜잭션 저장 → `fetchSockets`, 세션 일괄 재검증 → `message:new` | 결과는 ack로 돌려준다. 클라이언트는 10초 타임아웃이고 낙관적 표시는 없다. |
| 이력 | `GET /rooms/:id/messages?cursor` | `(createdAt, id)` 역순으로 30건씩 키셋 페이지네이션. 웹은 Virtuoso와 `useInfiniteQuery`를 쓰고, 실시간 메시지를 버퍼에 모았다가 병합한다. |
| 데이터 | SQLite, Prisma 7 | User, Session, Room, RoomMember, Message. 모든 FK가 `onDelete: Cascade`다. |
| 프로세스 내 상태 | 폐기 계열 레지스트리, 로그인 rate limit 저장소, Socket.IO 방 | 모두 메모리에 있다. 재시작하면 사라지고, 여러 인스턴스 사이에서 공유되지 않는다. |

---

## 3. 개선 항목

각 항목은 **문제점 → 개선 내용 → 예상 효과 → 난이도·우선순위** 순서로 적는다.

### A. 인증과 세션

#### A1. 다중 탭 refresh 경합으로 인한 강제 로그아웃 — 난이도 중, **P0**

**문제점**
- 탭마다 `AuthProvider`가 따로 떠서 각자 refresh 타이머를 돌리고, 마운트될 때도 refresh를 호출한다(`apps/web/src/hooks/AuthContext.tsx:103`).
- refresh 쿠키는 브라우저 안에서 하나다. 두 탭이 같은 쿠키 R1로 거의 동시에 refresh하면 서버는 한쪽만 회전시키고, 다른 쪽은 `usedAt`이 이미 찍힌 토큰으로 본다. 이것을 재사용(탈취 의심)으로 판정해 **계열 전체를 폐기**한다(`apps/api/src/lib/session.ts:173`, `:194`).
- 동시 refresh가 일어나는 상황은 흔하다. 세션을 복원할 때 탭 여러 개를 한꺼번에 열거나, 절전에서 깨어나 밀린 타이머가 동시에 실행되거나, 브라우저를 재시작해 탭이 일괄 복원되는 경우다.
- 그 결과 사용자는 아무 잘못 없이 모든 탭에서 로그아웃되고 소켓도 끊긴다. 보안 장치가 정상 사용 패턴을 공격으로 오인하는 셈이다.

**개선 내용**
1. **클라이언트 단일화(1차 방어)**: refresh를 Web Locks API(`navigator.locks.request("moa-refresh", …)`)로 직렬화한다. 락을 잡은 뒤 다른 탭이 이미 새 토큰을 받았는지 `BroadcastChannel("moa-auth")`로 확인하고, 받았으면 그 토큰을 재사용한다. 로그인과 로그아웃도 같은 채널로 알려 모든 탭의 상태를 맞춘다.
2. **서버 유예 구간(2차 방어)**: 업계에서 흔히 쓰는 refresh 유예 구간을 둔다. 직전 토큰이 `usedAt` 후 짧은 시간(예: 10초) 안에 다시 쓰였고 그 후속 토큰이 아직 한 번도 쓰이지 않았다면, 계열을 폐기하지 않고 **같은 후속 세션**의 액세스 토큰을 다시 발급한다. 이를 위해 `Session.replacedById`를 추가한다. 유예 구간 밖의 재사용이나 후속 토큰이 이미 쓰인 뒤의 재사용은 지금처럼 폐기한다.
3. 탭 사이 경합을 재현하는 통합 테스트를 추가한다. 같은 쿠키로 `POST /refresh`를 동시에 두 번 보냈을 때 둘 다 200이고 계열이 살아 있어야 한다.

**예상 효과**: 다중 탭과 복원 시나리오에서 강제 로그아웃이 사라진다. 탈취 탐지는 유예 구간 밖에서 그대로 유지된다.

**모던 웹 근거**
- [MDN — Web Locks API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API): `navigator.locks.request()`는 같은 출처의 탭과 워커가 공유하는 락이다. refresh를 탭 사이에서 직렬화하는 1차 방어의 표준 근거다.
- [MDN — Broadcast Channel API](https://developer.mozilla.org/en-US/docs/Web/API/Broadcast_Channel_API): 같은 출처의 탭끼리 메시지를 주고받는 채널이다. 새 토큰 공유와 로그인·로그아웃 동기화에 쓴다.
- [MDN — HTTP 쿠키 사용하기](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Cookies), [MDN — Set-Cookie](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie): 쿠키는 브라우저(프로필) 단위로 하나라서 모든 탭이 같은 refresh 쿠키를 공유한다는 전제, 그리고 `HttpOnly`·`Secure`·`SameSite`·`Path` 속성의 의미를 확인한다.
- [web.dev — First-party cookie recipes](https://web.dev/articles/first-party-cookie-recipes): 퍼스트 파티 쿠키 권장 조합. `__Host-` 접두사는 `Path=/`를 요구하므로 지금의 `path=/api/auth`를 유지하려면 `__Secure-` 접두사가 현실적인 선택이다.

#### A2. 401과 소켓 인증 실패 시 자동 복구 경로 없음 — 난이도 중, **P0**

**문제점**
- refresh는 14분 `setTimeout` 하나에만 의존한다. 백그라운드 탭의 타이머 지연, 절전, 네트워크 단절로 이 타이머를 놓치면 액세스 토큰이 만료된다.
- REST 클라이언트(`apps/web/src/api.ts`)에는 401을 받으면 refresh하고 다시 시도하는 처리가 없다. 방 목록과 이력은 "불러오지 못했습니다"로 끝난다.
- 서버는 토큰이 만료되면 소켓을 끊고(`apps/api/src/ws/socket.ts:90`), 클라이언트는 **같은 만료 토큰으로** 즉시 다시 연결을 시도한다. 이 핸드셰이크가 `unauthorized`로 실패해도 refresh를 유도하는 처리가 없어서, 다음 타이머가 돌 때까지 실시간 수신이 멈춘다. 사용자가 알 수 있는 표시도 없다(F2 참고).

**개선 내용**
1. `api.ts`의 `fetch` 래퍼에 **401 → refresh(single-flight, A1의 락 사용) → 원 요청 1회 재시도**를 넣는다. refresh까지 실패하면 `AuthContext`에 세션 종료를 알리고 `/login?reason=expired`로 보낸다.
2. 소켓의 `connect_error`가 `unauthorized`이면 refresh 후 새 토큰으로 다시 연결한다. 실패가 이어지면 지수 백오프를 쓰고 상한을 둔다.
3. 타이머 방식은 유지하되, `visibilitychange`(visible)와 `online` 이벤트에서 토큰 남은 시간을 확인해 2분 이하이면 즉시 refresh한다.
4. 토큰 만료 시각을 클라이언트가 계산하도록 refresh와 login 응답에 `expiresAt`을 함께 내려준다.

**예상 효과**: 탭을 오래 두었다가 돌아와도 별도 조작 없이 화면이 이어진다. "가끔 메시지가 안 온다"는 유형의 재현이 어려운 장애가 없어진다.

**모던 웹 근거**
- [MDN — 401 Unauthorized](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/401): 401 응답은 "재인증하면 다시 시도할 수 있다"는 의미다. 401 → refresh → 1회 재시도 흐름의 근거다.
- [MDN — Page Visibility API](https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API), [MDN — Document: visibilitychange 이벤트](https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilitychange_event): 백그라운드 탭은 타이머가 지연되거나 묶여 실행될 수 있다. 다시 보일 때(`visibilityState === "visible"`) 토큰 남은 시간을 점검하는 근거다.
- [MDN — Window: online 이벤트](https://developer.mozilla.org/en-US/docs/Web/API/Window/online_event): 네트워크가 돌아온 시점을 받아 refresh와 재연결을 시작한다.
- [web.dev — Back/forward cache](https://web.dev/articles/bfcache), [MDN — Window: pageshow 이벤트](https://developer.mozilla.org/en-US/docs/Web/API/Window/pageshow_event): 뒤로/앞으로 캐시에서 복원된 페이지(`event.persisted`)는 JS 상태가 그대로 살아 있으므로, 복원 시에도 토큰과 소켓 상태를 다시 확인해야 한다.
- [web.dev — Implement error handling when using the Fetch API](https://web.dev/articles/fetch-api-error-handling), [MDN — AbortSignal.timeout()](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout_static): 네트워크 오류와 HTTP 오류를 나눠 처리하고, 요청마다 타임아웃을 거는 방법.

### B. 실시간 전송

#### B1. 메시지 전송 멱등성과 재전송 UX — 난이도 중, **P0**

**문제점**
- `message:send`에는 클라이언트가 만든 식별자가 없다. 10초 타임아웃(`ChatInput.tsx:30`) 뒤에도 서버에서는 이미 저장되었을 수 있는데, 사용자에게는 "이력을 새로고침해 주세요"라고만 안내한다. 사용자가 다시 보내면 **같은 메시지가 두 번 저장된다**.
- 낙관적 표시가 없어서 느린 회선에서는 버튼만 비활성화된 채 기다리게 된다. 한 번에 한 건만 보낼 수 있다(`pending`).
- 연결이 끊긴 상태에서 보내면 바로 거절되고, 나중에 보낼 큐가 없다. 서버의 `SESSION_SETUP_PENDING` 주석은 "클라이언트가 큐에 넣고 다시 시도한다"고 하지만 실제 클라이언트에는 큐가 없다(`apps/api/src/ws/socket.ts:186` 부근). 계약과 구현이 어긋나 있다.

**개선 내용**
1. 스키마: `Message.clientId String?`과 `@@unique([senderId, clientId])`를 추가한다.
2. 프로토콜: `message:send { roomId, text, clientId }`. 서버는 같은 `(senderId, clientId)`가 이미 있으면 **기존 행을 그대로 ack**하고 다시 브로드캐스트하지 않는다.
3. 클라이언트 보낼 큐: 메시지를 `clientId`(UUID)와 함께 즉시 목록에 "전송 중"으로 표시한다. ack를 받으면 서버 행으로 바꾸고, 실패하면 "다시 보내기 / 삭제"를 보여준다. 재연결과 `SESSION_SETUP_PENDING`이면 큐를 자동으로 다시 보낸다.
4. `message:new`로 내 메시지가 먼저 도착하면 `clientId`로 낙관적 항목과 맞춰 하나로 합친다.

**예상 효과**: 중복 메시지가 사라지고, 끊긴 상황에서 입력한 메시지도 잃지 않는다. 체감 전송 지연이 거의 0이 된다. 지금은 "새로고침하라"는 안내를 사용자가 직접 처리해야 한다.

**모던 웹 근거**
- [MDN — Crypto.randomUUID()](https://developer.mozilla.org/en-US/docs/Web/API/Crypto/randomUUID): 보안 컨텍스트에서 쓸 수 있는 v4 UUID 생성기. `clientId` 생성에 별도 라이브러리가 필요 없다.
- [web.dev — Offline UX design guidelines](https://web.dev/articles/offline-ux-design-guidelines), [web.dev — Understanding low bandwidth and high latency](https://web.dev/articles/network-connections-unreliable): "전송 중 / 실패 / 다시 보내기" 상태를 사용자에게 보여주고, 느리거나 끊기는 회선을 정상 상황으로 설계하라는 가이드.
- [MDN — IndexedDB API](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API), [web.dev — Storage for the web](https://web.dev/articles/storage-for-the-web), [web.dev Learn PWA — Offline data](https://web.dev/learn/pwa/offline-data): 보낼 큐를 새로고침·탭 종료 뒤에도 유지하려면 메모리 대신 IndexedDB에 둔다(선택 사항, 2단계 이후 검토).

#### B2. 재연결마다 이력 전체를 다시 받음 → 증분 동기화 — 난이도 중, P1

**문제점**
- 소켓이 다시 연결될 때마다 방 화면은 `refetchMessages()`를 호출한다(`RoomPage.tsx:206`). 무한 쿼리의 refetch는 **이미 불러온 모든 페이지를 순서대로 다시 요청**한다. 과거를 300건 읽은 상태라면 요청 10번이 나간다.
- 재연결은 드문 일이 아니다. B3 때문에 최소 15분마다 한 번씩 일어난다.
- 이 refetch와 실시간 병합의 경합을 막느라 `pendingLive`, `bufferingHistory`, `settleHistoryBuffer`, 캐시 구독 같은 정교한 장치가 쌓였다(N04, N10, N11 주석). 복잡도 자체가 위험 요인이다.

**개선 내용**
1. API: `GET /rooms/:id/messages?after=<messageId>&limit=100`을 추가한다. 키셋 정방향 조회이고 `hasMore`를 함께 준다.
2. 재연결하면 캐시에 있는 가장 최신 메시지 id를 `after`로 넘겨 **빈 구간만** 받아 앞쪽 페이지에 병합한다. `hasMore`가 참이면(공백이 너무 큼) 최신 페이지만 새로 받고 과거 페이지는 버린다.
3. 대안이나 보완으로 Socket.IO의 `connectionStateRecovery`를 켤 수 있다. 다만 B3에서 재인증 방식을 바꾸기 전에는 서버가 끊는 경우(`io server disconnect`)가 복구 대상이 아니므로, 1번과 2번을 기본으로 한다.
4. 증분 병합으로 바꾼 뒤에는 refetch와 병합 사이 경합을 막던 버퍼 장치를 줄일 수 있는지 다시 검토한다.

**예상 효과**: 재연결 비용이 O(불러온 페이지 수)에서 O(빈 구간)으로 줄고, 이력 병합 코드도 단순해진다.

**모던 웹 근거**
- [web.dev — Virtualize large lists with react-window](https://web.dev/articles/virtualize-long-lists-react-window): 긴 목록은 보이는 부분만 렌더링한다. 지금 쓰는 Virtuoso의 접근과 같은 원리이며, 불러온 페이지가 늘수록 재요청 비용만 남는다는 점을 보여준다.
- [web.dev — How large DOM sizes affect interactivity](https://web.dev/articles/dom-size-and-interactivity): DOM 크기가 커질수록 상호작용 지연이 늘어난다. 공백이 클 때 과거 페이지를 버리는 정책의 근거다.
- [MDN — overflow-anchor](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/overflow-anchor), [web.dev — Cumulative Layout Shift (CLS)](https://web.dev/articles/cls): 위쪽에 이력을 붙일 때 스크롤 위치가 튀지 않도록 하는 스크롤 앵커링과, 예상치 못한 레이아웃 이동을 재는 지표.

#### B3. 토큰 만료 때마다 소켓을 끊는 구조 → 연결 중 재인증 — 난이도 중, P1

**문제점**
- 핸드셰이크 토큰의 만료 시각에 서버가 연결을 끊는다. 결국 활성 사용자는 15분마다 연결 해제 → 재핸드셰이크 → 방 재가입(DB 조회 4회 이상) → 이력 refetch를 겪는다.
- 끊긴 사이에 도착한 메시지는 B2의 refetch로만 메워진다.

**개선 내용**
- 클라이언트→서버 이벤트 `auth:refresh { token }`을 추가한다. 서버는 새 토큰을 검증하고 `sub`와 계열이 같은지 확인한 뒤 `socket.data.sessionId`와 `expiresAt`을 바꾸고 만료 타이머를 다시 건다. 연결은 유지한다.
- `AuthContext`가 refresh에 성공하면 `connectSocket()` 대신 이 이벤트를 보낸다. 만료 타이머는 갱신하지 못한 소켓만 끊는 안전장치로 남긴다.
- 핸드셰이크에서 JWT 페이로드를 직접 base64로 다시 파싱하는 부분(`socket.ts:69`)은 `jwtVerify`가 이미 검증한 `exp`를 `verifyAccessToken`이 반환하게 바꿔 없앤다.

**예상 효과**: 주기적인 강제 재연결이 사라진다. 그에 딸린 DB 부하와 수신 공백도 함께 사라진다.

### C. 데이터 모델과 API

#### C1. 방 상세 API 부재 — 난이도 하, P1

**문제점**: 방 화면은 방 하나의 이름과 가입 여부를 알려고 `GET /api/rooms` 전체 목록을 불러와서 `find`한다(`RoomPage.tsx:45`). 방이 늘어날수록 첫 진입이 느려진다. 딥링크로 들어온 경우 "없는 방"과 "아직 목록에 반영 안 된 방"을 구별할 수도 없다.

**개선 내용**: `GET /api/rooms/:id` → `{ id, name, createdAt, memberCount, isMember, role }`를 추가하고, 없으면 `404 ROOM_NOT_FOUND`를 돌려준다. 방 화면은 이 쿼리(`["room", id]`)만 사용한다.

**예상 효과**: 방 화면 진입 비용이 방 개수와 무관해지고, 오류 상태가 정확해진다.

#### C2. 방 목록 페이지네이션과 정렬 기준 — 난이도 중, P1

**문제점**: `listRooms`는 모든 방을 생성일 역순으로 반환하고, 방마다 멤버 수를 세는 하위 쿼리를 붙인다(`room.service.ts:23`). 상한이 없다. 활동 중인 방이 위로 오지 않아서 탐색 가치가 떨어진다.

**개선 내용**
- `Room.lastMessageAt DateTime?`(메시지 저장 트랜잭션 안에서 갱신)과 `Room.memberCount Int`(가입·탈퇴 시 증감)를 비정규화 컬럼으로 둔다.
- `GET /api/rooms?cursor&limit=30&sort=active|new&q=`로 키셋 페이지네이션과 이름 검색(`q`는 접두 또는 부분 일치)을 제공한다. 인덱스는 `@@index([lastMessageAt, id])`다.
- 화면은 "내 방"(가입한 방, 최근 활동 순)과 "둘러보기"(공개 방)로 나눈다. 지금은 한 목록에 섞여 있다.

**예상 효과**: 목록 응답 크기가 일정해지고, 사용자가 자기 대화로 바로 돌아갈 수 있다.

**모던 웹 근거**
- [MDN — Intersection Observer API](https://developer.mozilla.org/en-US/docs/Web/API/Intersection_Observer_API): 목록 끝 근처에 닿았을 때 다음 페이지를 불러오는 무한 스크롤의 표준 감지 방식.
- [web.dev — Virtualize large lists with react-window](https://web.dev/articles/virtualize-long-lists-react-window): 방 목록도 커지면 메시지 목록과 같은 가상화 기준을 적용한다.

#### C3. 방 소유자·나가기·이름 변경·삭제 — 난이도 중, P1

**문제점**: `Room`에 만든 사람 정보가 없고 `RoomMember`에 역할이 없다. 방 이름을 바꾸거나, 방을 지우거나, 나갈 방법이 전혀 없다. 잘못 만든 방, 테스트 방, 같은 이름의 방(이름 중복 허용)이 영구히 공개 목록에 쌓인다.

**개선 내용**
- 스키마: `Room.createdById`, `RoomMember.role ("owner" | "member")`, `Room.deletedAt`(소프트 삭제).
- API:
  - `DELETE /rooms/:id/members/me`: 나가기. 소유자가 마지막 멤버가 아니면 소유권을 가장 오래된 멤버에게 넘긴다.
  - `PATCH /rooms/:id { name }`: 소유자만.
  - `DELETE /rooms/:id`: 소유자만, 소프트 삭제.
- 실시간: 나가기와 삭제 시 해당 사용자 소켓을 `socketsLeave`로 방에서 빼고, 방에 `room:updated`, `room:deleted`, `member:joined`, `member:left`를 알린다. 지금은 가입할 때 `socketsJoin`만 있고 반대 경로가 없다.
- 기획 결정: 방 이름 중복을 허용할지 정한다. 허용한다면 목록에 만든 사람과 멤버 수를 보여 구분하게 한다.

**예상 효과**: 사용자가 공간을 정리할 수 있게 되고, 공개 목록이 오염되지 않는다. 이후 모더레이션(신고, 추방)의 기반이 된다.

#### C4. 읽음 위치·안 읽음 수·최근 메시지 미리보기 — 난이도 중, P1

**문제점**: 사용자가 어디까지 읽었는지 저장하지 않는다. 방 목록에서는 새 메시지가 있는지 알 수 없고, 방에 들어가면 늘 최신 위치에서 시작한다. 그래서 놓친 대화의 시작점을 찾기 어렵다.

**개선 내용**
- `RoomMember.lastReadMessageId String?`, `lastReadAt DateTime?`를 추가한다.
- `PUT /rooms/:id/read { messageId }`: 단조 증가만 허용한다. 클라이언트가 바닥에 닿았을 때와 탭이 보일 때 디바운스해서 보낸다.
- 방 목록 응답에 `unreadCount`(상한 99+, `(createdAt,id) > lastRead` 개수)와 `lastMessage { text 앞 80자, sender, createdAt }`를 담는다.
- 방 화면은 안 읽은 메시지가 있으면 "여기부터 안 읽음" 구분선을 그리고, 그 위치로 첫 스크롤한다.

**예상 효과**: 메신저의 기본 기대("어디에 새 메시지가 왔나")를 충족해 재방문 동선이 생긴다.

**모던 웹 근거**
- [MDN — Page Visibility API](https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API): 탭이 실제로 보일 때만 읽음 위치를 올린다(숨은 탭에서 "읽음" 처리하지 않음).
- [MDN — Intersection Observer API](https://developer.mozilla.org/en-US/docs/Web/API/Intersection_Observer_API): 마지막 메시지나 "여기부터 안 읽음" 구분선이 화면에 들어왔는지 감지해 읽음 위치를 갱신한다.

#### C5. 계정 삭제 시 메시지 연쇄 삭제 — 난이도 하, P2

**문제점**: `Message.sender`가 `onDelete: Cascade`다(`schema.prisma:59`). 앞으로 계정 삭제 기능이 생기면 그 사용자가 남긴 메시지가 다른 사람의 대화에서도 통째로 사라져, 대화 맥락이 끊긴다.

**개선 내용**: `senderId`를 nullable + `onDelete: SetNull`로 바꾸고, 표시할 때 "탈퇴한 사용자"로 보여준다. 또는 `User.deletedAt`으로 소프트 삭제하고 사용자명은 익명화한다. 개인정보 삭제 요구와 대화 보존 중 어느 쪽을 우선할지는 정책으로 정해 문서화한다.

**예상 효과**: 계정 수명주기 기능을 넣기 전에 데이터 정책을 확정해 둘 수 있다.

**모던 웹 근거**
- [web.dev Learn Privacy](https://web.dev/learn/privacy): 데이터 최소화와 사용자의 삭제 요구를 설계 단계에서 다루라는 가이드. 익명화와 보존 정책을 정할 때 참고한다.

#### C6. 만료된 세션 행이 쌓임 — 난이도 하, P1

**문제점**: refresh 한 번마다 `Session` 행이 새로 생기고, 예전 행은 지워지지 않는다. 활성 탭 하나가 하루에 약 100행을 만들고, 이 행들은 7일 만료 뒤에도 남는다.

**개선 내용**: 시작할 때와 그 뒤 1시간마다 `expiresAt < now - 1d`인 행을 지우는 정리 작업을 둔다. 회전된 행(`usedAt`이 있는 행)은 A1의 유예 구간과 재사용 탐지에 필요한 기간 동안만 보관한다. 계열 단위 감사가 필요하면 별도 `SessionFamily` 테이블로 요약한다.

**예상 효과**: 세션 테이블 크기가 활성 사용자 수에 비례하는 수준에서 유지된다.

#### C7. SQLite 운영 설정 — 난이도 하, P1

**문제점**: 기본 저널 모드(rollback journal)로 돌고 있어서 쓰기 트랜잭션이 읽기를 막는다. 채팅은 쓰기와 읽기가 섞여서 계속 들어오는 패턴이라 동시 사용자가 늘면 `SQLITE_BUSY`가 날 수 있다.

**개선 내용**: 연결할 때 `PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;`을 적용한다. 운영 DB를 Postgres 등으로 바꿀 계획이라면 그 시점과 기준(동시 접속 수, 여러 인스턴스 필요 여부)을 H1에 함께 적는다.

**예상 효과**: 읽기와 쓰기가 서로 막지 않게 되고, 잠금 오류가 줄어든다.

### D. 보안과 남용 방지

#### D1. 메시지·방 생성·가입·refresh 남용 방지 부재 — 난이도 하, **P0**

**문제점**: rate limit은 로그인에만 있다(`routes/auth.ts:61`). 아래 경로는 무제한이다.
- `message:send`: 스크립트 하나로 방 전체에 메시지를 쏟아부을 수 있다. 메시지마다 DB 쓰기와 전체 브로드캐스트가 일어난다(E1).
- `POST /api/rooms`: 공개 목록을 스팸 방으로 채울 수 있다.
- `POST /api/auth/register`: 계정을 대량으로 만들 수 있고, 매번 argon2 연산(19MiB)이 돌아서 CPU와 메모리 고갈 공격에 쓸 수 있다.
- `POST /api/auth/refresh`: 무제한.
- 로그인 제한의 키가 `username:IP`라서 IP를 바꿔 가며 한 계정을 노리는 공격은 막지 못한다.

**개선 내용**

| 대상 | 기준(초안) |
| --- | --- |
| `message:send` | 사용자별 토큰 버킷 초당 5건, 버스트 10. 넘으면 ack `RATE_LIMITED`와 `retryAfterMs`. |
| `POST /rooms` | 사용자별 시간당 10건. |
| `POST /register` | IP별 시간당 5건. |
| `POST /refresh` | 계열별 분당 10건. |
| 로그인 | 기존 `username:IP` 제한에 더해 **계정별** 실패 누적(예: 15분에 20회)을 두고, 넘으면 점진적으로 지연시킨다. |

- 모든 429에 `Retry-After`를 붙인다. 클라이언트는 남은 시간을 안내한다.
- argon2 연산은 동시 실행 수에 상한을 둔다(세마포어). 그래야 가입이나 로그인 폭주가 다른 요청을 굶기지 않는다.

**예상 효과**: 혼자서도 서비스를 마비시킬 수 있는 경로가 막힌다.

**모던 웹 근거**
- [MDN — 429 Too Many Requests](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/429), [MDN — Retry-After](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Retry-After): 제한을 넘으면 429와 `Retry-After`(초 또는 HTTP 날짜)를 돌려주는 것이 표준 계약이다. 소켓 ack의 `retryAfterMs`도 이 의미에 맞춘다.

#### D2. 로그인 시간차로 사용자명 존재 여부 노출 — 난이도 하, P2

**문제점**: 없는 사용자이면 argon2 검증을 건너뛰고 바로 반환한다(`auth.service.ts:36`). 응답 시간 차이로 계정이 있는지 알아낼 수 있다. 가입 API의 409로도 알 수 있으므로 영향은 제한적이지만, 로그인 쪽 차이는 비용 없이 없앨 수 있다.

**개선 내용**: 사용자가 없을 때도 고정된 더미 해시로 `verifyPassword`를 실행해 응답 시간을 맞춘다. 가입 쪽 노출은 기획상 감수하는 것으로 결정하고 문서에 남긴다.

**예상 효과**: 자동화된 계정 수집 비용이 커진다.

#### D3. 쿠키 기반 엔드포인트의 Origin 검증 — 난이도 하, P2

**문제점**: `/refresh`와 `/logout`의 CSRF 방어는 `SameSite=Strict`에만 기대고 있다. 같은 사이트에 속한 다른 서브도메인이나 오래된 브라우저 환경에서는 이 방어가 약해진다. 액세스 토큰을 응답 본문으로 돌려주는 `/refresh`는 CORS로 보호되지만, 방어를 한 겹 더 두는 편이 싸다.

**개선 내용**: 쿠키를 읽는 엔드포인트에서 `Origin`(없으면 `Sec-Fetch-Site`)이 허용 목록에 있는지 검사하고, 아니면 403을 반환한다.

**예상 효과**: 배포 도메인 구성이 바뀌어도 CSRF 방어가 유지된다.

**모던 웹 근거**
- [MDN — Cross-site request forgery (CSRF)](https://developer.mozilla.org/en-US/docs/Web/Security/Attacks/CSRF): `SameSite` 쿠키는 CSRF 방어의 한 겹일 뿐이며, Origin 검사나 Fetch Metadata 같은 추가 방어를 함께 권한다.
- [MDN — Origin 헤더](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Origin), [MDN — Sec-Fetch-Site](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Sec-Fetch-Site): 검사할 두 헤더의 정의. `Sec-Fetch-Site`는 브라우저가 붙이는 금지 헤더라 스크립트가 위조할 수 없다.
- [web.dev — Protect your resources from web attacks with Fetch Metadata](https://web.dev/articles/fetch-metadata): `Sec-Fetch-*` 헤더로 리소스 격리 정책을 만드는 방법과 예시 코드.
- [web.dev — SameSite cookies explained](https://web.dev/articles/samesite-cookies-explained), [web.dev — Understanding "same-site" and "same-origin"](https://web.dev/articles/same-site-same-origin): "same-site"는 등록 가능한 도메인 기준이라 서브도메인끼리는 같은 사이트로 취급된다. 문제점에 적은 서브도메인 위험의 근거다.
- [MDN — CORS](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS): CORS는 응답 읽기를 막을 뿐 요청 자체(부수 효과)를 막지는 않는다. `/logout`처럼 본문이 필요 없는 요청에 Origin 검증이 필요한 이유다.

#### D4. 보안 응답 헤더와 CSP — 난이도 하, P1 _(모던 웹 가이드 보완 항목)_

**문제점**
- API는 Hono `secureHeaders`를 쓰고 있지만(`apps/api/src/app.ts:19`) 기본 설정이라 **Content-Security-Policy가 없다**. 웹 문서(`index.html`)를 내려주는 쪽은 배포 방식이 정해지지 않아 보안 헤더 설정 자체가 없다.
- 모아는 사용자가 입력한 텍스트를 다른 사용자 화면에 그리는 앱이다. 지금은 React의 자동 이스케이프가 유일한 XSS 방어선이다. 링크 미리보기, 마크다운, 첨부 같은 기능이 붙으면 위험이 커진다. XSS가 한 번 성공하면 메모리에 있는 액세스 토큰을 가져가거나 사용자 대신 메시지를 보낼 수 있다.
- `index.html`에 테마 초기화용 인라인 스크립트가 있어서, CSP를 넣을 때 `'unsafe-inline'`을 허용하는 쉬운 길로 빠지기 쉽다.
- 클릭재킹 방지(`frame-ancestors`)와 HSTS도 웹 문서 응답에는 보장되지 않는다.

**개선 내용**
- 웹 문서 응답에 **strict CSP**를 적용한다. `script-src`는 nonce나 hash 기반으로 하고(인라인 테마 스크립트는 hash로 허용), `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`을 둔다. `connect-src`에는 API와 소켓 출처만 넣는다(G1의 `VITE_API_ORIGIN`과 같은 값).
- 처음에는 `Content-Security-Policy-Report-Only`로 배포해 위반을 수집하고, 정리한 뒤 강제 모드로 바꾼다.
- 함께 둘 헤더: `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Cross-Origin-Opener-Policy: same-origin`. API는 `secureHeaders` 설정을 명시적으로 적어 기본값 변경에 휘둘리지 않게 한다.
- 헤더 값은 G1의 환경 변수 스키마에 넣어 개발과 운영에서 다르게 줄 수 있게 한다.

**예상 효과**: XSS가 생겨도 스크립트 실행과 외부 전송이 막혀 피해 범위가 줄어든다. 클릭재킹과 HTTPS 강등을 막는다.

**모던 웹 근거**
- [web.dev — Mitigate cross-site scripting (XSS) with a strict CSP](https://web.dev/articles/strict-csp): nonce·hash 기반 strict CSP 구성법과 Report-Only로 단계적으로 도입하는 절차.
- [web.dev — Security headers quick reference](https://web.dev/articles/security-headers): CSP, HSTS, X-Content-Type-Options, COOP 등 권장 보안 헤더 한눈에 보기.
- [MDN — Content-Security-Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy), [MDN — CSP: frame-ancestors](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors): 지시어별 정의. `frame-ancestors`로 클릭재킹을 막는다.
- [MDN — Strict-Transport-Security](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Strict-Transport-Security), [MDN — X-Content-Type-Options](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/X-Content-Type-Options), [MDN — Cross-Origin-Opener-Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cross-Origin-Opener-Policy): 각 헤더의 의미와 권장 값.
- [web.dev — Referer and Referrer-Policy best practices](https://web.dev/articles/referrer-best-practices): `strict-origin-when-cross-origin`을 기본 Referrer-Policy로 권하는 근거.

### E. 성능

#### E1. 전송 경로의 중복 DB 조회와 브로드캐스트 비용 — 난이도 중, P1

**문제점**: 메시지 한 건을 처리하는 데 다음이 필요하다.
1. 세션 조회 → 2. 멤버십 조회 → 3. 트랜잭션 안에서 세션을 다시 조회하고 INSERT → 4. `fetchSockets()`로 방의 모든 소켓 수집(`socket.ts:260`) → 5. 그 소켓들의 세션 일괄 조회(`socket.ts:266`) → 6. 소켓마다 개별 `emit`.

폐기는 이미 두 경로로 처리된다. `session:<familyId>` 방 단위의 `disconnectSockets`와 프로세스 내 레지스트리(`isFamilyRevoked`)다. 그래서 5번 DB 일괄 조회는 같은 일을 두 번 하는 셈이다. 방 인원이 N명이면 메시지마다 O(N) 객체를 할당하고 IN 쿼리를 날린다. 개별 `emit`이라 Socket.IO의 방 브로드캐스트 최적화(패킷 한 번 인코딩)도 쓰지 못한다.

**개선 내용**
- 폐기 처리를 **이벤트 기반**으로 정리한다. 폐기를 결정하는 순간 레지스트리를 표시하고(지금도 함), 해당 계열 소켓에 `disconnectSockets`(지금도 함), `socketsLeave`로 모든 `conversation:` 방에서 즉시 제거한다(추가). 이 셋이 동기적으로 끝나면, 이후 브로드캐스트는 `io.to(room).except(revokedRoom).emit()` 한 번으로 충분하다.
- 전송할 때 세션 확인은 트랜잭션 안의 1회만 남긴다. 멤버십 확인도 같은 트랜잭션에서 처리한다.
- 결과적으로 메시지당 DB 왕복이 5회에서 2회(트랜잭션 1회 + 커밋)로 줄고, 브로드캐스트는 O(1) 호출이 된다.
- 지금의 F01 경합 방어가 이 구조에서도 성립하는지는 기존 통합 테스트(로그아웃, 재사용 시 소켓 끊김)와, 폐기와 전송이 동시에 일어나는 경우의 테스트로 검증한다.

**예상 효과**: 처리량이 늘고 지연이 줄며, 소켓 코드가 단순해진다.

#### E2. 인증된 REST 요청마다 세션 조회 — 난이도 하, P2

**문제점**: `requireAuth`는 JWT를 검증한 뒤 매번 `Session`을 조회한다. 즉시 폐기를 보장하려는 의도는 맞지만, 액세스 토큰 수명이 15분이라 비용 대비 이득이 작다.

**개선 내용**: 먼저 프로세스 내 폐기 레지스트리(`isFamilyRevoked`)를 확인하고, DB 조회는 짧은 TTL(예: 30초) LRU 캐시로 바꾼다. 폐기 이벤트가 생기면 캐시도 무효화한다. 단, 여러 인스턴스로 확장하면 레지스트리 공유가 필요하므로 H1과 함께 결정한다.

**예상 효과**: 읽기 위주 API의 DB 부하가 절반 수준으로 준다.

#### E3. 실사용자 성능 지표(필드 데이터) 수집 — 난이도 하, P2 _(모던 웹 가이드 보완 항목)_

**문제점**
- 지금 성능 기준은 번들 분리와 Lighthouse 점수, 즉 **실험실 데이터**뿐이다. Lighthouse는 첫 로드를 재므로, 채팅 앱에서 실제로 느려지는 지점(오래 켜 둔 세션에서 보내기, 과거 이력 불러오기, 방 전환)은 잡히지 않는다.
- 과거 이력을 위에 붙일 때의 레이아웃 이동, Enter 전송 직후의 입력 반응성은 사용자 기기와 이력 길이에 따라 달라지는데 측정 수단이 없다.

**개선 내용**
- `web-vitals` 라이브러리로 LCP, INP, CLS를 수집하고, attribution 빌드로 느린 상호작용의 대상 요소와 지연 구간(입력 지연, 처리, 표시)을 함께 남긴다.
- G3의 로그·지표 경로로 보낸다. 기준은 Core Web Vitals의 "좋음" 구간(75번째 백분위 기준 LCP 2.5초, INP 200ms, CLS 0.1 이하)으로 둔다.
- 앱 고유 지표(전송 → ack 왕복 시간, 재연결 후 공백 채우기 시간)는 같은 경로로 함께 수집해 B1, B2의 효과를 숫자로 확인한다.

**예상 효과**: 개선 효과를 실제 사용자 기준으로 검증할 수 있고, 회귀를 배포 직후 알아챌 수 있다.

**모던 웹 근거**
- [web.dev — Web Vitals](https://web.dev/articles/vitals): Core Web Vitals(LCP, INP, CLS)의 정의와 "좋음" 기준값, 75번째 백분위 측정 원칙.
- [web.dev — Interaction to Next Paint (INP)](https://web.dev/articles/inp), [web.dev — Optimize INP](https://web.dev/articles/optimize-inp): 채팅처럼 상호작용이 많은 앱에서 가장 중요한 반응성 지표와 개선 방법.
- [web.dev — Cumulative Layout Shift (CLS)](https://web.dev/articles/cls): 이력 앞붙이기, 이미지 로드 등으로 생기는 레이아웃 이동 측정.
- [web.dev — Why lab and field data can be different](https://web.dev/articles/lab-and-field-data-differences), [web.dev — Debug performance in the field](https://web.dev/articles/debug-performance-in-the-field): Lighthouse(실험실)와 실사용(필드) 데이터가 다른 이유, attribution으로 필드에서 원인을 찾는 방법.
- [GoogleChrome/web-vitals (GitHub)](https://github.com/GoogleChrome/web-vitals), [MDN — PerformanceObserver](https://developer.mozilla.org/en-US/docs/Web/API/PerformanceObserver): 수집 라이브러리와 그 기반이 되는 브라우저 API.

### F. 제품과 UX

#### F1. Enter 전송과 한글 IME 조합 처리 — 난이도 하, **P0**

**문제점**: 입력창은 `<textarea>`인데 키 처리가 없다(`ChatInput.tsx:66`). Enter는 줄바꿈만 하고, 보내려면 버튼을 눌러야 한다. 채팅 앱의 기본 기대와 다르다. 단순히 Enter 전송만 추가하면, 한글 조합 중 Enter에서 마지막 글자가 중복되거나 잘리는 잘 알려진 버그가 생긴다.

**개선 내용**: Enter는 전송, Shift+Enter는 줄바꿈으로 한다. `event.nativeEvent.isComposing`이거나 `keyCode === 229`이면 무시한다. 입력 높이는 내용에 따라 늘어나게 하고 최대 6줄로 제한한다. 4000자 제한은 3500자를 넘을 때부터 남은 글자 수를 보여준다. 모바일에서는 Enter를 줄바꿈으로 유지할지 기획에서 정한다.

**예상 효과**: 핵심 동작인 "보내기"의 마찰이 사라진다.

**모던 웹 근거**
- [MDN — KeyboardEvent.isComposing](https://developer.mozilla.org/en-US/docs/Web/API/KeyboardEvent/isComposing), [MDN — Element: compositionend 이벤트](https://developer.mozilla.org/en-US/docs/Web/API/Element/compositionend_event): IME 조합 중 키 입력은 `isComposing`이 참이다. 조합 중 Enter를 무시하는 처리의 표준 근거다. (`keyCode === 229`는 오래된 브라우저 대비용 보조 조건으로만 둔다.)
- [MDN — enterkeyhint](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Global_attributes/enterkeyhint): 모바일 가상 키보드의 Enter 키 라벨을 `send`로 바꿀 수 있다. 모바일에서 Enter를 줄바꿈으로 둘지 정할 때 함께 검토한다.
- [MDN — field-sizing](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/field-sizing): `field-sizing: content`로 `<textarea>` 높이를 내용에 맞춘다. 지원하지 않는 브라우저는 지금처럼 JS로 높이를 계산하는 방식으로 대체한다.
- [web.dev — Optimize INP](https://web.dev/articles/optimize-inp): 키 입력 처리기는 가볍게 유지하고 무거운 작업은 다음 프레임으로 미룬다. 전송 직후 입력창 비우기를 먼저 그려 반응성을 지킨다.

#### F2. 연결 상태 표시 — 난이도 하, P1

**문제점**: 소켓이 끊겨도 화면에는 아무 변화가 없다. 사용자는 보내기를 눌러 실패한 뒤에야 알게 된다.

**개선 내용**: 소켓 상태(`connecting / connected / reconnecting / offline`)를 `useSyncExternalStore`로 노출한다. 방 화면 상단에 "다시 연결하는 중…" 띠를 띄우고, 다시 연결되면 1초 동안 "연결됨"을 보인다. 오프라인일 때도 입력은 막지 않고 B1의 큐에 쌓는다.

**예상 효과**: 실시간 앱의 신뢰도가 오르고, 장애를 사용자가 스스로 이해할 수 있다.

**모던 웹 근거**
- [MDN — Navigator.onLine](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/onLine), [MDN — Window: online 이벤트](https://developer.mozilla.org/en-US/docs/Web/API/Window/online_event): 브라우저의 온라인 여부 신호. 소켓 상태와 함께 "오프라인" 표시의 입력으로 쓴다(`onLine`이 참이어도 실제 연결은 실패할 수 있으므로 소켓 상태를 우선한다).
- [MDN — ARIA live regions](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Guides/Live_regions): 연결 상태 띠는 `role="status"`(polite)로 알려 스크린리더 사용자도 끊김과 복구를 알 수 있게 한다.
- [web.dev — Offline UX design guidelines](https://web.dev/articles/offline-ux-design-guidelines): 오프라인 상태를 알리고, 오프라인에서도 가능한 동작은 막지 말라는 가이드.

#### F3. 방 목록의 이중 진입점과 실시간 갱신 — 난이도 하, P1

**문제점**
- 각 행의 방 카드 전체가 방으로 가는 링크인데 오른쪽에 "참여하기" 버튼이 또 있다. 가입하지 않은 사람이 카드를 누르면 참여 안내 화면으로 가고, 버튼을 누르면 바로 가입한다. 같은 행에서 두 동작이 갈려 예측하기 어렵다.
- 다른 사람이 만든 새 방, 멤버 수 변화, 새 메시지가 목록에 반영되지 않는다. 다시 들어오거나 새로고침해야 한다(`refetchOnWindowFocus: false`).

**개선 내용**
- 행 클릭 하나로 통일한다. 가입하지 않은 방은 미리보기(방 정보와 최근 메시지 몇 건, 서버 정책에 따라)와 "참여" 버튼이 있는 화면으로 보낸다.
- `room:created`, `room:updated`, `room:activity` 이벤트로 목록 캐시를 갱신한다. 최소한 포커스를 다시 얻을 때 refetch를 켠다.

**예상 효과**: 탐색 흐름이 단순해지고, 목록이 살아 있게 느껴진다.

**모던 웹 근거**
- [MDN — Page Visibility API](https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API): 탭이 다시 보일 때 목록을 갱신하는 근거. TanStack Query의 `refetchOnWindowFocus`도 이 신호에 기반한다.
- [web.dev — Back/forward cache](https://web.dev/articles/bfcache): 뒤로 가기로 목록에 돌아왔을 때 오래된 화면이 그대로 보일 수 있으므로 `pageshow`에서 갱신 여부를 판단한다.

#### F4. 메시지 날짜 구분선과 연속 메시지 묶기 — 난이도 하, P2

**문제점**: 메시지에는 `HH:MM`만 표시된다(`MessageBubble.tsx`). 무한 스크롤로 며칠 전 대화를 불러오면 언제 한 말인지 알 수 없다. 같은 사람이 잇달아 보낸 메시지마다 아바타와 이름이 반복된다.

**개선 내용**: 날짜가 바뀌는 지점에 "2026년 11월 25일 (수)" 구분선을 넣는다. 같은 발신자가 5분 안에 이어 보낸 메시지는 아바타와 이름을 생략한다. 시간에 마우스를 올리면 전체 날짜와 시각을 보여준다.

**예상 효과**: 긴 이력의 가독성이 좋아진다.

**모던 웹 근거**
- [MDN — Intl.DateTimeFormat](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/DateTimeFormat), [MDN — Intl.RelativeTimeFormat](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/RelativeTimeFormat): 날짜 구분선("2026년 11월 25일 (수)")과 "어제", "3일 전" 같은 상대 시각을 로케일에 맞게 만드는 표준 API.
- [MDN — `<time>` 요소](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/time): 표시 시각을 `<time datetime="…">`으로 감싸 기계가 읽을 수 있는 전체 시각을 함께 둔다. 마우스 오버 툴팁의 원본 값으로도 쓴다.

#### F5. 오류 피드백 — 난이도 하, P1

**문제점**
- 방 화면에서 참여에 실패하면 아무 안내 없이 목록으로 이동한다(`RoomPage.tsx`의 `join`).
- 이력을 불러오지 못해도 재시도 버튼이 없다.
- 방 만들기는 성공할 때까지 버튼을 계속 누를 수 있다(중복 생성 가능).
- 서버 오류 메시지가 한국어 문자열로 고정되어 있고, 클라이언트가 그 문자열 일부를 비교해 분기한다(`LoginPage.tsx`의 `includes("올바르지 않습니다")`).

**개선 내용**: 오류 코드에서 메시지로 바꾸는 매핑 표를 클라이언트에 하나로 모은다(G2와 연동). 참여 실패는 토스트로 알리고 화면에 머문다. 이력 오류에는 "다시 시도"를 둔다. 방 만들기는 요청 중 버튼을 비활성화한다.

**예상 효과**: 실패 상황에서 사용자가 무엇을 해야 할지 알 수 있고, 문자열이 바뀌어도 분기가 깨지지 않는다.

**모던 웹 근거**
- [web.dev — Implement error handling when using the Fetch API](https://web.dev/articles/fetch-api-error-handling): 네트워크 실패, HTTP 오류, 응답 파싱 오류를 구분해 각각 다른 안내와 재시도를 제공하는 방법.
- [MDN — ARIA live regions](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Guides/Live_regions), [MDN — aria-live](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Attributes/aria-live): 토스트는 `role="status"`, 즉시 알려야 할 오류는 `role="alert"`로 구분해 보조 기술에 전달한다.

#### F6. 가입 직후 온보딩 — 난이도 하, P2

**문제점**: 가입하면 바로 방 목록으로 간다. 처음 온 사용자는 가입한 방이 없고 목록에는 남의 방만 있어서, 무엇부터 할지 안내가 없다. 비밀번호 규칙은 힌트로만 보이고, 입력 중에 검증하지 않는다.

**개선 내용**
- 가입한 방이 0개이면 목록 상단에 "추천 방 참여 / 새 방 만들기" 두 갈래 안내를 보인다. 추천 기준은 C2의 활동 순 상위 3개다.
- 가입 폼에서 사용자명 형식과 비밀번호 길이를 입력하는 동안 바로 검증한다. 사용자명 중복 확인(`GET /auth/username-available`)을 추가할지는 D2의 노출 정책과 함께 정한다.

**예상 효과**: 첫 메시지를 보내기까지의 시간이 줄어든다(활성화 지표).

**모던 웹 근거**
- [web.dev — Sign-up form best practices](https://web.dev/articles/sign-up-form-best-practices): 가입 폼 권장 사항(입력 중 검증, 비밀번호 규칙을 미리 보여주기, 비밀번호 보기 버튼 등).
- [web.dev Learn Forms — Help users enter the right data in forms](https://web.dev/learn/forms/validation), [MDN — Constraint validation](https://developer.mozilla.org/en-US/docs/Web/HTML/Guides/Constraint_validation): HTML 제약 속성과 Constraint Validation API로 실시간 검증을 구현하는 방법.

#### F7. 접근성: 화면 전환 시 제목·포커스, 동작 줄이기, 자동 점검 — 난이도 하, P1 _(모던 웹 가이드 보완 항목)_

**문제점**
- 새 메시지를 알리는 live region(`RoomPage.tsx`의 `role="status"`)과 `:focus-visible` 스타일은 이미 있다. 다만 SPA 화면 전환을 다루는 장치가 없다.
- 문서 제목이 화면과 관계없이 항상 "모아 — 메시징"이다(`index.html`). 탭, 방문 기록, 스크린리더에서 어느 방인지 구분할 수 없다.
- 화면을 전환한 뒤 포커스를 옮기는 코드가 없다(`focus()` 호출 없음). 키보드·스크린리더 사용자는 전환이 일어났는지 알기 어렵고, 이전 위치에서 길을 잃는다.
- `global.css`의 transition·animation에 `prefers-reduced-motion` 대응이 없다.
- 접근성을 자동으로 점검하는 테스트가 없다(G4).

**개선 내용**
- 화면별로 `document.title`을 바꾼다. 예: "방 이름 — 모아", C4 이후에는 "(3) 방 이름 — 모아".
- 화면 전환 뒤 주 제목(`h1`, `tabindex="-1"`)으로 포커스를 옮긴다. 방 화면에서는 입력창으로 바로 보내는 편이 나은지 기획에서 정한다.
- 메시지 목록 컨테이너에 `role="log"`를 줄지 검토한다. 이미 별도 live region이 있으므로 둘 중 하나만 써서 같은 메시지를 두 번 읽지 않게 하고, 실제 스크린리더(NVDA, VoiceOver)로 확인한다.
- `@media (prefers-reduced-motion: reduce)`에서 애니메이션과 부드러운 스크롤을 끈다.
- 보내기 버튼, 방 목록 행, 비밀번호 보기 버튼 등 터치 대상이 최소 48×48px인지 확인한다. 색 대비는 다크 모드까지 포함해 점검한다.
- G4의 Playwright E2E에 axe 기반 자동 접근성 검사를 넣는다.

**예상 효과**: 키보드·스크린리더 사용자가 화면 전환과 대화 흐름을 따라갈 수 있다. 접근성 회귀를 자동으로 잡는다.

**모던 웹 근거**
- [web.dev Learn Accessibility](https://web.dev/learn/accessibility): 접근성 전반 학습 과정.
- [web.dev Learn Accessibility — Page structure](https://web.dev/learn/accessibility/structure), [web.dev Learn Accessibility — JavaScript](https://web.dev/learn/accessibility/javascript): 페이지 제목과 랜드마크, SPA 라우트 전환 시 제목 갱신과 포커스 관리.
- [web.dev Learn Accessibility — Focus](https://web.dev/learn/accessibility/focus), [MDN — Keyboard-navigable JavaScript widgets](https://developer.mozilla.org/en-US/docs/Web/Accessibility/Guides/Keyboard-navigable_JavaScript_widgets): 포커스 순서와 `tabindex="-1"`로 프로그램 포커스를 주는 방법, 키보드로 조작 가능한 위젯 만들기.
- [MDN — ARIA: log role](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Roles/log_role), [MDN — ARIA live regions](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Guides/Live_regions): 채팅처럼 새 항목이 순서대로 쌓이는 영역에 쓰는 `log` 역할과 live region 사용법.
- [web.dev Learn Accessibility — Animation and motion](https://web.dev/learn/accessibility/motion), [MDN — prefers-reduced-motion](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/At-rules/@media/prefers-reduced-motion): 동작 줄이기 설정 존중.
- [web.dev — Accessible tap targets](https://web.dev/articles/accessible-tap-targets), [web.dev Learn Accessibility — Color and contrast](https://web.dev/learn/accessibility/color-contrast): 터치 대상 크기(48×48px)와 색 대비 기준.
- [web.dev Learn Accessibility — Automated testing](https://web.dev/learn/accessibility/test-automated): 자동 접근성 검사 도구와 한계.

#### F8. 인증 폼 자동완성과 비밀번호 관리자 호환 — 난이도 하, P2 _(모던 웹 가이드 보완 항목)_

**문제점**
- `PasswordInput`이 모드와 관계없이 `autoComplete="current-password"`로 고정되어 있다(`apps/web/src/components/Inputs.tsx:15`). 가입 탭에서도 "기존 비밀번호"로 표시되므로 브라우저와 비밀번호 관리자가 강력한 비밀번호를 제안하지 않고, 새 자격 증명을 저장하라고 묻지 않을 수 있다.
- 로그인과 가입이 같은 URL의 같은 `<form>`에서 탭으로만 바뀐다. 비밀번호 관리자는 폼의 의도를 구분하기 어렵다.
- 비밀번호 규칙 힌트(`field-hint`)가 입력란과 `aria-describedby`로 연결되어 있지 않다. 오류가 있을 때만 오류 문구가 연결된다.

**개선 내용**
- 가입 모드에서는 `autocomplete="new-password"`, 로그인 모드에서는 `current-password`를 쓴다. `PasswordInput`이 `autoComplete`를 props로 받게 바꾼다.
- 가능하면 `/login`과 `/signup`으로 URL을 나눈다. F6의 온보딩 흐름과 함께 정한다.
- 비밀번호 힌트에 id를 주고 `aria-describedby`로 항상 연결한다. 오류가 있으면 힌트와 오류를 함께 연결한다.

**예상 효과**: 비밀번호 관리자 사용자가 강한 비밀번호로 가입하고, 다음 로그인에서 자동 입력을 바로 쓸 수 있다. 가입·로그인 이탈이 준다.

**모던 웹 근거**
- [web.dev — Sign-in form best practices](https://web.dev/articles/sign-in-form-best-practices), [web.dev — Sign-up form best practices](https://web.dev/articles/sign-up-form-best-practices): 로그인과 가입 폼을 분리하고 `autocomplete` 값을 정확히 주라는 권장 사항.
- [MDN — HTML autocomplete 속성](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/autocomplete), [MDN — `<input type="password">`](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/input/password): `username`, `current-password`, `new-password` 토큰의 정의.
- [web.dev Learn Forms — Autofill](https://web.dev/learn/forms/autofill): 자동완성이 동작하도록 폼을 구성하는 방법.

### G. 운영과 품질

#### G1. 설정 하드코딩과 테스트의 개발 DB 공유 — 난이도 하, **P0**

**문제점**
- `db.ts`는 `DATABASE_URL`이 반드시 `apps/api/dev.db` 절대경로와 같아야 한다고 강제한다(`db.ts:21`). 그래서 다른 DB 파일, 테스트 DB, 운영 경로를 쓸 수 없다.
- 그 결과 통합 테스트가 **개발 DB를 그대로 쓰고** `afterAll`에서 행을 지운다. 테스트가 실패하거나 중단되면 데이터가 남고, 개발 중에 테스트를 돌리면 로컬 데이터와 섞인다.
- CORS와 Socket.IO origin(`constants.ts`), 웹의 API 주소(`api.ts`, `socket.ts`)가 `localhost`로 고정되어 있다. 쿠키에 `secure: true`가 고정되어 있어 HTTPS가 아닌 사설 IP 환경에서는 동작하지 않는다.

**개선 내용**
- API: `zod`로 환경 변수 스키마를 만든다(`DATABASE_URL`, `CORS_ORIGINS`(목록), `COOKIE_SECURE`, `PORT`, `JWT_*`). 경로 일치 검사는 개발 모드의 경고로 낮춘다.
- 웹: `import.meta.env.VITE_API_ORIGIN`을 쓰고, 개발에서는 Vite proxy(`/api`, `/socket.io`)로 같은 출처를 만든다. 이렇게 하면 `localhost`와 `127.0.0.1`을 섞었을 때 쿠키가 갈라지는 문제도 함께 사라진다.
- 테스트: 실행마다 임시 SQLite 파일을 만들고 `prisma migrate deploy`를 적용해 격리한다.

**예상 효과**: 배포와 CI가 가능한 구조가 되고, 테스트가 개발 데이터를 건드리지 않는다.

**모던 웹 근거**
- [web.dev — Understanding "same-site" and "same-origin"](https://web.dev/articles/same-site-same-origin): `localhost`와 `127.0.0.1`은 서로 다른 사이트다. 둘을 섞으면 쿠키가 갈라지는 이유이며, Vite proxy로 같은 출처를 만드는 개선의 근거다.
- [MDN — Set-Cookie](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie): `Secure` 속성은 HTTPS(보안 컨텍스트)에서만 설정된다. `COOKIE_SECURE`를 환경 변수로 빼야 하는 이유다.

#### G2. API 명세 보강 — 난이도 하, P1

**문제점**: `api-spec.md`는 경로 표 한 장이다. 오류 코드 목록(`INVALID_CURSOR`, `SESSION_SETUP_PENDING`, `RATE_LIMITED` 등), 소켓 ack 오류 형식, 서버가 연결을 끊는 조건과 클라이언트가 해야 할 일, rate limit, 토큰 수명이 적혀 있지 않다. B1의 큐 재전송 주석처럼 코드 주석에만 있는 계약도 있다.

**개선 내용**: 아래 절을 추가한다.
1. 오류 코드 표: 코드, HTTP 상태, 의미, 클라이언트 권장 동작.
2. 소켓 이벤트 계약: 이벤트별 페이로드, ack, 오류, 멱등성 규칙.
3. 연결 수명주기: 핸드셰이크, 재인증, 끊김 사유별 대응.
4. 제한값: 입력 길이, rate limit, 페이지 크기.

Hono RPC 타입이 이미 있으므로, OpenAPI 생성(`hono-openapi`)을 도입할지도 함께 검토한다.

**예상 효과**: 클라이언트 구현과 리뷰의 기준이 생긴다. 앞으로 모바일 같은 다른 클라이언트가 붙을 때 비용이 준다.

**모던 웹 근거**
- [MDN — 401 Unauthorized](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/401), [MDN — 429 Too Many Requests](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/429), [MDN — 503 Service Unavailable](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/503): 오류 코드 표의 HTTP 상태를 표준 의미에 맞춘다. 애플리케이션 코드(`RATE_LIMITED` 등)는 상태 코드 위에 덧붙이는 세부 정보로 둔다.

#### G3. 헬스체크·로깅·정상 종료 — 난이도 하, P2

**문제점**
- `/api/health`는 DB를 확인하지 않고 항상 `ok`를 반환한다.
- 로그는 `console.error` 한 줄뿐이다. 요청 id, 지연 시간, 소켓 이벤트 지표가 없다.
- SIGTERM이 오면 소켓에 종료를 알리지 않고 프로세스가 끝난다.

**개선 내용**
- `/api/health`(liveness)와 `/api/ready`(DB `SELECT 1`)로 나눈다.
- 구조화 로그(pino)와 요청 id를 넣는다. 기본 지표로 메시지 처리 지연, 연결 수, 인증 실패 수를 남긴다.
- 종료 시 새 연결을 받지 않고, 소켓을 정리하고, Prisma 연결을 닫는다.

**예상 효과**: 장애를 탐지하고 원인을 분석할 수 있다.

**모던 웹 근거**
- [MDN — 503 Service Unavailable](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/503), [MDN — Retry-After](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Retry-After): `/api/ready`가 DB에 닿지 못하면 503을 돌려주고, 종료 중에는 `Retry-After`를 붙여 로드 밸런서와 클라이언트가 재시도 시점을 알게 한다.

#### G4. 테스트 공백 — 난이도 중, P1

**문제점**: API 통합 테스트(8개)는 인증과 폐기 경합에 집중되어 있다. 웹 테스트는 입력 컴포넌트 하나뿐이다. 가장 복잡한 코드인 `RoomPage`의 실시간·이력 병합과 `AuthContext`의 세대(generation) 처리는 자동 테스트가 없다. `messageOrder.ts`의 순수 함수도 단위 테스트가 없다.

**개선 내용**
- 단위: `planLiveMerge`와 `isNewerMessage` 표 기반 테스트(같은 시각 다른 id, 오래된 버퍼 메시지, 중복).
- 통합(API): 동시 refresh(A1), 멱등 전송(B1), rate limit(D1), `after` 증분 조회(B2).
- E2E(Playwright, 두 브라우저 컨텍스트): README의 "두 브라우저로 확인" 8단계를 자동화한다. 탭 두 개 시나리오와 오프라인 전환 후 복구 시나리오를 추가한다.

**예상 효과**: 앞으로 이 개선안을 리팩터링할 때 기존의 미세한 경합 방어(N04, N10, N11, F01)가 깨지지 않게 지킬 수 있다.

**모던 웹 근거**
- [web.dev Learn Testing](https://web.dev/learn/testing): 단위·통합·E2E 테스트의 역할 분담과 브라우저 자동화 테스트 작성 가이드.
- [web.dev Learn Accessibility — Automated testing](https://web.dev/learn/accessibility/test-automated): E2E에 자동 접근성 검사를 함께 넣는 방법(F7과 연동).

### H. 아키텍처

#### H1. 단일 프로세스 전제 상태의 명시와 분리 지점 — 난이도 상, P2

**문제점**: 아래 상태가 모두 프로세스 메모리에 있다. 인스턴스를 두 개 이상 띄우면 각각 깨진다.

| 상태 | 위치 | 여러 인스턴스일 때 결과 |
| --- | --- | --- |
| 폐기 계열 레지스트리 | `lib/session.ts` | 다른 인스턴스는 폐기 사실을 모른다(DB 조회로만 막음). |
| 로그인 rate limit 저장소 | `hono-rate-limiter` 기본 메모리 저장소 | 인스턴스 수만큼 제한이 완화된다. |
| Socket.IO 방 | 기본 in-memory adapter | 다른 인스턴스에 붙은 사용자에게 메시지가 가지 않는다. |
| `getRealtimeServer()` 전역 | `lib/realtime.ts` | REST와 소켓이 반드시 같은 프로세스여야 한다. |

**개선 내용**: 지금 당장 확장할 필요는 없다. 다만 (1) 이 전제를 README와 설계 문서에 명시하고, (2) 위 네 가지를 인터페이스(`RevocationStore`, `RateLimitStore`, `Broadcaster`)로 감싸 메모리 구현을 기본으로 둔다. 확장할 때는 Redis 구현과 `@socket.io/redis-adapter`로 갈아 끼운다. DB 전환(C7)과 같은 시점에 결정한다.

**예상 효과**: 확장할 때 고쳐야 할 범위가 인터페이스 구현 교체로 한정된다.

---

## 4. 실행 계획(제안)

| 단계 | 묶음 | 목표 | 완료 기준 |
| --- | --- | --- | --- |
| 1단계 (1~2주) | G1 → A1 → A2 → F1 → D1 | 정상 사용 중의 강제 로그아웃·멈춤·남용 제거 | 탭 두 개를 동시에 새로고침해도 세션이 유지된다. 30분 백그라운드 후 복귀하면 수신이 자동으로 재개된다. 초당 6건 이상 전송은 거절된다. 테스트는 임시 DB를 쓴다. |
| 2단계 (2~3주) | B1 → B3 → B2 → E1 → F2 → G2 → D4 | 전송 신뢰성과 실시간 효율 | 타임아웃 후 다시 보내도 중복이 0건이다. 1시간 사용에 재연결 0회(네트워크 이상이 없을 때). 재연결 시 요청 1회로 공백이 채워진다. 메시지당 DB 왕복은 2회 이하다. 웹 문서 응답에 strict CSP가 적용된다(Report-Only로 시작). |
| 3단계 (2~3주) | C1 → C6 → C7 → C2 → C3 → C4 → F3 → F5 → F7 | 방 관리와 탐색 | 방 상세, 나가기, 이름 변경, 삭제가 된다. 목록은 페이지 단위로 내려오고, 안 읽음 수가 보이며, 활동 순으로 정렬된다. 화면마다 문서 제목과 포커스가 바뀐다. |
| 4단계 (지속) | G4, F4, F6, F8, D2, D3, E2, E3, C5, G3, H1 | 품질과 확장 준비 | E2E로 핵심 시나리오와 접근성을 자동 검증한다. 필드 Core Web Vitals를 수집한다. 상태 저장소를 인터페이스로 분리한다. |

### 마이그레이션 메모

- 스키마 변경을 한 번에 몰지 않고 단계별 마이그레이션으로 나눈다.
  - 1단계: `Session.replacedById`
  - 2단계: `Message.clientId` + 유니크 인덱스
  - 3단계: `Room.createdById`, `lastMessageAt`, `memberCount`, `deletedAt`, `RoomMember.role`, `lastReadMessageId`
- `Room.createdById`, `memberCount`, `lastMessageAt`은 기존 데이터로 채운다(가장 먼저 가입한 멤버를 소유자로, 멤버 수와 마지막 메시지 시각은 집계해서).
- 소켓 프로토콜 변경(`clientId`, `auth:refresh`, 새 이벤트)은 하위 호환으로 추가한다. 서버가 `clientId`가 없는 전송도 당분간 받게 하면 웹과 API를 따로 배포할 수 있다.

---

## 5. 이번 범위에서 다루지 않은 것

1:1과 비공개 방, 파일 첨부, 반응과 스레드, 푸시 알림, 검색 엔진, 모바일 앱, 다국어 지원은 새 기능이다. 이것들은 별도 연구(향후 방향)의 결과에 따라 우선순위를 정한다. 다만 C3(역할), C4(읽음 위치), B1(clientId), H1(저장소 인터페이스)은 그 기능들의 공통 기반이 되므로 먼저 처리할 가치가 있다.

---

## 6. 모던 웹 가이드 참고 자료

본문의 **모던 웹 근거**에서 인용한 문서다. 모두 2026-12-02에 접속해 존재를 확인했다. web.dev는 [GoogleChrome/web.dev](https://github.com/GoogleChrome/web.dev), MDN은 [mdn/content](https://github.com/mdn/content) 저장소가 원본이다.

### 인증·쿠키·보안

| 문서 | 관련 항목 |
| --- | --- |
| [MDN — HTTP 쿠키 사용하기](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Cookies) | A1 |
| [MDN — Set-Cookie](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie) | A1, G1 |
| [web.dev — First-party cookie recipes](https://web.dev/articles/first-party-cookie-recipes) | A1 |
| [web.dev — SameSite cookies explained](https://web.dev/articles/samesite-cookies-explained) | D3 |
| [web.dev — Understanding "same-site" and "same-origin"](https://web.dev/articles/same-site-same-origin) | D3, G1 |
| [MDN — Cross-site request forgery (CSRF)](https://developer.mozilla.org/en-US/docs/Web/Security/Attacks/CSRF) | D3 |
| [MDN — Origin](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Origin) | D3 |
| [MDN — Sec-Fetch-Site](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Sec-Fetch-Site) | D3 |
| [web.dev — Fetch Metadata](https://web.dev/articles/fetch-metadata) | D3 |
| [MDN — CORS](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS) | D3 |
| [web.dev — Mitigate XSS with a strict CSP](https://web.dev/articles/strict-csp) | D4 |
| [web.dev — Security headers quick reference](https://web.dev/articles/security-headers) | D4 |
| [MDN — Content-Security-Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy) | D4 |
| [MDN — CSP: frame-ancestors](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors) | D4 |
| [MDN — Strict-Transport-Security](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Strict-Transport-Security) | D4 |
| [MDN — X-Content-Type-Options](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/X-Content-Type-Options) | D4 |
| [MDN — Cross-Origin-Opener-Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cross-Origin-Opener-Policy) | D4 |
| [web.dev — Referer and Referrer-Policy best practices](https://web.dev/articles/referrer-best-practices) | D4 |
| [web.dev Learn Privacy](https://web.dev/learn/privacy) | C5 |

### 탭 간 조정·페이지 수명주기·네트워크

| 문서 | 관련 항목 |
| --- | --- |
| [MDN — Web Locks API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API) | A1 |
| [MDN — Broadcast Channel API](https://developer.mozilla.org/en-US/docs/Web/API/Broadcast_Channel_API) | A1 |
| [MDN — Page Visibility API](https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API) | A2, C4, F3 |
| [MDN — Document: visibilitychange 이벤트](https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilitychange_event) | A2 |
| [MDN — Window: online 이벤트](https://developer.mozilla.org/en-US/docs/Web/API/Window/online_event) | A2, F2 |
| [MDN — Navigator.onLine](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/onLine) | F2 |
| [web.dev — Back/forward cache](https://web.dev/articles/bfcache) | A2, F3 |
| [MDN — Window: pageshow 이벤트](https://developer.mozilla.org/en-US/docs/Web/API/Window/pageshow_event) | A2 |
| [web.dev — Fetch API 오류 처리](https://web.dev/articles/fetch-api-error-handling) | A2, F5 |
| [MDN — AbortSignal.timeout()](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout_static) | A2 |
| [MDN — Crypto.randomUUID()](https://developer.mozilla.org/en-US/docs/Web/API/Crypto/randomUUID) | B1 |
| [MDN — IndexedDB API](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API) | B1 |
| [web.dev — Storage for the web](https://web.dev/articles/storage-for-the-web) | B1 |
| [web.dev Learn PWA — Offline data](https://web.dev/learn/pwa/offline-data) | B1 |
| [web.dev — Offline UX design guidelines](https://web.dev/articles/offline-ux-design-guidelines) | B1, F2 |
| [web.dev — Understanding low bandwidth and high latency](https://web.dev/articles/network-connections-unreliable) | B1 |

### HTTP 상태와 API 계약

| 문서 | 관련 항목 |
| --- | --- |
| [MDN — 401 Unauthorized](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/401) | A2, G2 |
| [MDN — 429 Too Many Requests](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/429) | D1, G2 |
| [MDN — Retry-After](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Retry-After) | D1, G3 |
| [MDN — 503 Service Unavailable](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/503) | G2, G3 |

### 성능

| 문서 | 관련 항목 |
| --- | --- |
| [web.dev Learn Performance](https://web.dev/learn/performance) | 전반 |
| [web.dev — Web Vitals](https://web.dev/articles/vitals) | E3 |
| [web.dev — Interaction to Next Paint (INP)](https://web.dev/articles/inp) | E3 |
| [web.dev — Optimize INP](https://web.dev/articles/optimize-inp) | F1, E3 |
| [web.dev — Cumulative Layout Shift (CLS)](https://web.dev/articles/cls) | B2, E3 |
| [web.dev — Why lab and field data can be different](https://web.dev/articles/lab-and-field-data-differences) | E3 |
| [web.dev — Debug performance in the field](https://web.dev/articles/debug-performance-in-the-field) | E3 |
| [GoogleChrome/web-vitals](https://github.com/GoogleChrome/web-vitals) | E3 |
| [MDN — PerformanceObserver](https://developer.mozilla.org/en-US/docs/Web/API/PerformanceObserver) | E3 |
| [web.dev — Virtualize large lists with react-window](https://web.dev/articles/virtualize-long-lists-react-window) | B2, C2 |
| [web.dev — How large DOM sizes affect interactivity](https://web.dev/articles/dom-size-and-interactivity) | B2 |
| [MDN — overflow-anchor](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/overflow-anchor) | B2 |
| [MDN — Intersection Observer API](https://developer.mozilla.org/en-US/docs/Web/API/Intersection_Observer_API) | C2, C4 |

### 입력·폼·UX

| 문서 | 관련 항목 |
| --- | --- |
| [MDN — KeyboardEvent.isComposing](https://developer.mozilla.org/en-US/docs/Web/API/KeyboardEvent/isComposing) | F1 |
| [MDN — Element: compositionend 이벤트](https://developer.mozilla.org/en-US/docs/Web/API/Element/compositionend_event) | F1 |
| [MDN — enterkeyhint](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Global_attributes/enterkeyhint) | F1 |
| [MDN — field-sizing](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/field-sizing) | F1 |
| [MDN — Intl.DateTimeFormat](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/DateTimeFormat) | F4 |
| [MDN — Intl.RelativeTimeFormat](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/RelativeTimeFormat) | F4 |
| [MDN — `<time>` 요소](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/time) | F4 |
| [web.dev — Sign-up form best practices](https://web.dev/articles/sign-up-form-best-practices) | F6, F8 |
| [web.dev — Sign-in form best practices](https://web.dev/articles/sign-in-form-best-practices) | F8 |
| [web.dev Learn Forms — Validation](https://web.dev/learn/forms/validation) | F5, F6 |
| [web.dev Learn Forms — Autofill](https://web.dev/learn/forms/autofill) | F8 |
| [MDN — Constraint validation](https://developer.mozilla.org/en-US/docs/Web/HTML/Guides/Constraint_validation) | F6 |
| [MDN — HTML autocomplete 속성](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/autocomplete) | F8 |
| [MDN — `<input type="password">`](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/input/password) | F8 |

### 접근성과 테스트

| 문서 | 관련 항목 |
| --- | --- |
| [web.dev Learn Accessibility](https://web.dev/learn/accessibility) | F7 |
| [web.dev Learn Accessibility — Page structure](https://web.dev/learn/accessibility/structure) | F7 |
| [web.dev Learn Accessibility — JavaScript](https://web.dev/learn/accessibility/javascript) | F7 |
| [web.dev Learn Accessibility — Focus](https://web.dev/learn/accessibility/focus) | F7 |
| [web.dev Learn Accessibility — Animation and motion](https://web.dev/learn/accessibility/motion) | F7 |
| [web.dev Learn Accessibility — Color and contrast](https://web.dev/learn/accessibility/color-contrast) | F7 |
| [web.dev — Accessible tap targets](https://web.dev/articles/accessible-tap-targets) | F7 |
| [MDN — ARIA live regions](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Guides/Live_regions) | F2, F5, F7 |
| [MDN — aria-live](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Attributes/aria-live) | F5 |
| [MDN — ARIA: log role](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Roles/log_role) | F7 |
| [MDN — Keyboard-navigable JavaScript widgets](https://developer.mozilla.org/en-US/docs/Web/Accessibility/Guides/Keyboard-navigable_JavaScript_widgets) | F7 |
| [MDN — prefers-reduced-motion](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/At-rules/@media/prefers-reduced-motion) | F7 |
| [web.dev Learn Accessibility — Automated testing](https://web.dev/learn/accessibility/test-automated) | F7, G4 |
| [web.dev Learn Testing](https://web.dev/learn/testing) | G4 |
