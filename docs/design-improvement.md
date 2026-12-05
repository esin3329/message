# 모아 기획·설계 개선안

작성일: 2026-11-25
대상: `app/apps/web`, `app/apps/api`, `app/apps/api/api-spec.md` (커밋 `728e4d2` 기준)
범위: 지금 설계의 결함과 부족한 점을 메우는 일. 장기 로드맵과 시장 동향은 다루지 않는다(별도 연구 과제).
보완: 2026-12-02, 모던 웹 가이드(web.dev, MDN Web Docs) 근거 추가. 관련 항목마다 **모던 웹 근거** 목록을 달고, 가이드 관점에서 빠진 4개 항목(D4, E3, F7, F8)을 더했다. 인용한 문서는 6절에 모았다.
감사 반영: 2026-12-02, PR #1 감사 지적에 따라 A1(유예 구간 쿠키 복구), A2(인증 거부와 일시 장애 구분), B1(브로드캐스트 실패 복구, 멱등 키 위치), B2(구독 준비 후 동기화, 큰 공백 처리), B3(재인증 경합), D1(토큰 버킷 완료 기준), D3(Origin 판정 표), D4(CSP 적용 방식, `frame-ancestors` 범위), E1(제외 방으로 경계 유지), G1(임시 DB 절차), 4절(단계 배치, 추정 전제, 파티셔닝 관계)을 고쳤다. 보충 지적에 따라 D3에 Origin·Sec-Fetch-Site 비교와 조합 기준, B2에 공백 처리 기준 표와 "누락 0건" 정의, 4절에 회귀 테스트 실행 순서를 더했다. 재감사 지적에 따라 A1·A2의 유예·재시도 시간 설계(유예 120초, 타임아웃 8초)와 늦은 응답의 쿠키 되돌림 대응, B1의 30초 주기 `sync:heads`, B2의 큰 공백 역방향 조회, E1·B2 동시 배포, D3 판정 우선순위를 고쳤다. 문서 간 계약(`MessageSendKey`, 7일 보관, `afterSeq` 커서)은 바꾸지 않았다.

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
2. **서버 유예 구간(2차 방어)**: 제시된 토큰이 `usedAt` 후 유예 구간 **W = 120초** 안에 다시 쓰였고 그 후속 토큰이 아직 한 번도 쓰이지 않았다면, 계열을 폐기하지 않고 **같은 후속 refresh 쿠키와 후속 세션의 액세스 토큰**을 다시 돌려준다.
   - **후속 쿠키를 복구하는 방법.** 지금 서버는 refresh 토큰의 해시만 저장한다(`session.ts:125-126`, `:155-157`, `:202-208`). 그래서 `replacedById`만으로는 첫 응답을 잃은 클라이언트에 줄 후속 refresh 원문을 되살릴 수 없다. 후속 토큰을 **결정적으로 파생**해 이 문제를 푼다. `R2 = base64url(HMAC-SHA256(REFRESH_DERIVE_KEY, R1 ‖ familyId))`로 만들고, DB에는 지금처럼 `hash(R2)`만 저장한다. 유예 요청이 R1을 들고 오면 서버가 같은 R2를 다시 계산할 수 있으므로 원문이나 암호문을 보관할 필요가 없다. R1을 가진 쪽만 R2를 얻을 수 있어서, 유예 구간이 원래 허용하는 범위보다 노출이 늘지 않는다. `REFRESH_DERIVE_KEY`는 G1의 환경 변수 스키마에 넣는다. 키를 교체하면 유예 구간 안의 요청만 영향을 받는다(최대 W = 120초).
   - 스키마: `Session.replacedById`(후속 세션 연결), `Session.graceUses Int`(이 토큰의 유예 재사용 횟수), `Session.graceStreak Int`(유예가 쓰인 연속 회전 수, 회전할 때 후속 세션으로 이어 씀)를 추가한다.
   - **시간 설계(A2의 재시도와 맞물림)**. 시각을 다음처럼 정의한다. t0 = 클라이언트가 refresh 요청을 보낸 시각, tc = 서버가 R1→R2 회전을 커밋한 시각(항상 t0 이후), 클라이언트 타임아웃 = t0 + 8초, 재시도 = 타임아웃 뒤 0.5초, 2초, 4초, 8초, 16초, 32초 간격(지터 ±20%), 유예 마감 = tc + 120초.
     - tc ≥ t0이므로 **t0 + 120초 이전의 모든 재시도는 유예 안**이다. 클라이언트는 t0를 기억하고, 재시도 일정을 t0 + 115초 안에서 끝낸다. 위 일정의 마지막 재시도는 대략 t0 + 70초다. 그 사이 `online` 이벤트가 오면 다음 재시도를 앞당긴다.
     - 예전 초안(유예 10초, 타임아웃 10초, 첫 재시도 1초)은 커밋 직후 응답을 잃으면 첫 재시도가 이미 유예 밖에 놓였다. 이 표가 그 문제를 고친 값이다.
     - **단절이 유예보다 길 때**: t0 + 115초까지 모든 재시도가 네트워크 오류로 끝나면, 클라이언트는 "R1이 이미 회전되었을 수 있음" 상태로 표시하고 refresh를 멈춘다. 네트워크가 돌아온 뒤 R1로 다시 시도하면 서버는 유예 밖 재사용으로 보고 계열을 폐기한다(첫 요청이 서버에 닿지 않았다면 정상 회전된다). 폐기되면 로그인 페이지로 이동하지 않고 **현재 화면 위의 재로그인 대화상자**를 띄워, 메모리에 있는 B1의 보낼 큐와 입력 중인 내용을 유지한다. 안내 문구는 "연결이 오래 끊겨 다시 로그인이 필요합니다"(`reason=network`)로 구분한다.
   - **늦게 도착한 응답이 쿠키를 되돌리는 문제**: 같은 R1으로 보낸 요청이 둘 있고(타임아웃 뒤 재시도 등), 재시도로 받은 R2가 이미 R3으로 회전된 뒤에 첫 요청의 응답(`Set-Cookie: R2`)이 늦게 도착하면 쿠키가 R2로 되돌아갈 수 있다.
     - 클라이언트 예방: refresh 락은 **fetch가 실제로 끝날 때까지**(응답 처리 완료 또는 `AbortSignal`로 중단 완료) 놓지 않는다. 타임아웃은 요청을 중단(abort)해서 처리한다. 중단된 요청의 응답은 처리되지 않으므로, 같은 브라우저 안에서는 이전 요청과 다음 요청이 겹치지 않는다. 중단 직전에 응답 헤더가 이미 처리되었다면 쿠키는 R2로 바뀌어 있고, 다음 재시도는 R2로 정상 회전한다.
     - 서버 허용: 그래도 쿠키가 되돌아간 경우를 위해, 유예 규칙은 체인의 어느 위치에도 같게 적용한다. R2를 제시했는데 R2는 쓰였고 그 후속 R3이 아직 쓰이지 않았으며 R2의 `usedAt`에서 120초 안이면, R2에서 다시 계산한 **R3 쿠키**를 돌려준다. 이 시간이 지나 되돌아간 쿠키가 쓰이면 재사용으로 폐기된다(보장 한계).
   - **경우별 동작**
     | 경우 | 동작 |
     | --- | --- |
     | 같은 R1로 동시 요청 2건 이상 | 첫 요청이 R1→R2로 회전한다. 나머지는 유예 경로로 **같은 R2**를 `Set-Cookie`로 받고, 후속 세션의 새 액세스 토큰을 받는다. 모든 응답이 같은 쿠키 값을 쓰므로 결과가 같다. |
     | 응답이 거꾸로 도착 | 쿠키 값이 모두 R2라서 마지막에 저장된 값이 무엇이든 같다. 액세스 토큰은 모두 같은 후속 세션의 유효한 토큰이다. |
     | 첫 응답 유실(네트워크 단절, 타임아웃) | 브라우저에는 R1이 남는다. A2의 재시도가 t0 + 115초 안에 R1로 다시 보내면 R2를 받는다. |
     | 응답 전에 탭이 닫힘 | 브라우저가 `Set-Cookie`를 저장했다면 R2가, 아니면 R1이 남는다. 120초 안에 다시 열면 복구된다. 120초가 지난 뒤 R1이 오면 탈취와 구별할 수 없으므로 **지금처럼 폐기하고 다시 로그인**하게 한다. 응답 유실과 탭 종료가 겹쳐야만 생기는 드문 경우로 보고 감수한다. |
     | 늦은 응답으로 쿠키가 한 단계 이전 값으로 돌아감 | 위 "서버 허용" 규칙으로 120초 안이면 최신 후속 쿠키를 다시 받는다. |
     | 유예 구간 밖의 재사용, 후속 토큰이 이미 쓰인 뒤의 재사용(두 단계 이상 이전 토큰), 토큰당 유예 재사용 5회 초과, 계열에서 유예가 연속 3회 회전에 걸쳐 쓰임 | 지금처럼 계열 전체를 폐기한다. |
     | 로그아웃이나 폐기 직후 R1 | 폐기 검사(`revokedAt`)를 유예 판정보다 먼저 하므로 유예로 살아나지 않는다. |
   - **보안 트레이드오프와 보장 한계**: 탈취된 R1이 정상 회전 뒤 120초 안에 쓰이면 공격자도 같은 R2를 받는다.
     - 보통은 다음 회전에서 탐지된다. 두 쪽 중 한쪽이 R2를 먼저 회전하고, 다른 쪽이 120초가 지난 뒤 R2를 쓰면 재사용으로 폐기된다. 정상 클라이언트는 14분마다 refresh하므로 공격자가 아무 때나 쓰면 대부분 이 경우에 걸린다.
     - **탐지되지 않는 경우**: 공격자가 매 회전마다 정상 사용자와 120초 안에서 같은 토큰을 쓰면(예: 정상 사용자의 refresh 시각을 예측해 맞추는 경우), 유예 규칙만으로는 탐지되지 않는다. 이 한계를 줄이려고 두 가지 상한을 둔다. 토큰당 유예 재사용은 5회까지만 허용한다. 계열에서 유예가 연속 3회 회전에 걸쳐 쓰이면, 정상적인 다중 탭 경합으로 보기 어려우므로 폐기한다(Web Locks가 있으면 정상 사용자는 유예를 거의 쓰지 않는다).
     - 유예 경로는 고정 이벤트(`refresh.grace`)와 횟수 지표(`auth.refresh_grace`)만 남긴다. IP, User-Agent, 계열 id는 개인정보와 세션 식별자이므로 로그에 싣지 않는다(G3). 그래서 직전 회전과 IP 대역이나 User-Agent를 비교하는 경고는 이 설계의 범위에서 뺀다. 필요해지면 식별자를 로그에 남기지 않는 서버 내부 비교로 다시 설계한다.
     - 유예 구간을 10초에서 120초로 늘리면서 이 노출 창도 커졌다. 응답 유실 복구(A2)를 위해 감수하는 비용이다.
3. **통합 테스트(성공 조건)**
   - 같은 R1로 `POST /refresh`를 동시에 2건, 5건 보내면 모두 200이고, `Set-Cookie` 값이 모두 같으며, 계열이 살아 있다.
   - 첫 응답을 버리고 R1로 다시 보내면 R2를 받고, 그 R2로 다음 회전이 성공한다.
   - 커밋 직후 응답을 버리고, A2의 재시도 일정(타임아웃 8초 + 0.5·2·4·8초…)을 가짜 시계로 재현하면 첫 재시도에서 R2를 받는다. 재시도가 t0 + 115초에 처음 서버에 닿아도 복구된다.
   - 121초 뒤 R1을 쓰면 401이 나고 계열이 폐기되며, 그 계열의 소켓이 끊긴다. 클라이언트는 재로그인 대화상자를 띄우고 보낼 큐를 유지한다.
   - 늦은 응답: R1 요청 #1의 응답을 붙잡아 둔 채 #2(유예)로 R2를 받고, R2→R3 회전 뒤 #1의 `Set-Cookie: R2`를 적용한다. 120초 안에 R2로 refresh하면 R3 쿠키를 받고 계열이 살아 있다. 121초 뒤면 폐기된다. 클라이언트 테스트에서는 락이 #1이 끝나기 전에 풀리지 않는다.
   - 같은 계열에서 3회 연속 회전에 유예를 쓰면 3번째에 폐기된다.
   - R3까지 회전된 뒤 R1을 쓰거나(두 단계 이전), 한 토큰의 유예 재사용이 6회째가 되면 계열이 폐기된다.
   - 로그아웃 뒤 유예 구간 안에서 R1을 쓰면 401이 난다.

**예상 효과**: 다중 탭, 복원, 120초 이내의 응답 유실 상황에서 강제 로그아웃이 사라진다. 그보다 긴 단절은 재로그인이 필요하지만 입력 중인 내용은 남는다. 탈취 탐지는 유예 구간 밖에서 그대로 유지된다. 유예 구간 안의 탈취는 대부분 다음 회전에서 탐지되지만, 매 회전을 맞춰 쓰는 공격은 위 상한으로만 제한된다.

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
1. `api.ts`의 `fetch` 래퍼에 **401 → refresh(single-flight, A1의 락 사용) → 원 요청 1회 재시도**를 넣는다.
2. **refresh 실패를 두 종류로 나눈다.** 일시적인 장애를 세션 만료로 취급하면 복구할 수 있는 상황에서 로그아웃시키게 된다.
   | refresh 결과 | 판정 | 클라이언트 동작 |
   | --- | --- | --- |
   | 401, 403(`INVALID_SESSION`, `SESSION_REUSED`, `ORIGIN_REJECTED`) | **인증 거부** | 세션을 종료하고, 다른 탭에도 `BroadcastChannel`로 알린 뒤 `/login?reason=expired`로 보낸다. |
   | 네트워크 오류(`fetch`의 `TypeError`), 타임아웃(`AbortSignal.timeout(8_000)`), 5xx, 429 | **재시도 가능** | 로그인 상태를 유지한 채 `degraded`로 표시하고(F2 띠), A1의 시간 설계대로 다시 시도한다(타임아웃 뒤 0.5·2·4·8·16·32초, 지터 ±20%, 첫 요청 시각 t0 + 115초 안에서 끝냄). 429는 `Retry-After`를 따른다. 원 요청은 "다시 시도" 가능한 오류로 화면에 돌려준다. |
   - 응답을 받지 못한 요청이 서버에서 이미 커밋되었을 수 있으므로, 재시도는 모두 A1의 유예 구간(커밋 후 120초) 안에 들어가야 한다. t0 + 115초 안에서 끝내면 커밋 시각과 관계없이 이 조건을 만족한다. 그때까지 실패하면 A1의 "단절이 유예보다 길 때" 경로를 따른다.
   - refresh 요청은 A1의 락 안에서만 보내고, 중단(abort)이 끝난 뒤에 락을 놓는다.
   - 서버는 refresh 거부 사유를 오류 코드로 구분해 내려준다(G2의 오류 코드 표).
3. 소켓의 `connect_error`가 `unauthorized`이면 refresh 후 새 토큰으로 다시 연결한다. refresh가 재시도 가능 오류로 실패하면 위 백오프를 따르고, 인증 거부일 때만 로그아웃한다.
4. 타이머 방식은 유지하되, `visibilitychange`(visible), `pageshow`(bfcache 복원), `online` 이벤트가 오면 토큰 남은 시간을 확인해 2분 이하이면 즉시 refresh한다. `online`은 "다시 시도해 볼 만하다"는 신호일 뿐 API 서버에 닿는다는 보장이 아니므로, 백오프 대기를 앞당기는 용도로만 쓴다.
5. 토큰 만료 시각을 클라이언트가 계산하도록 refresh와 login 응답에 `expiresAt`을 함께 내려준다.
6. 테스트: refresh를 네트워크 오류, 타임아웃, 503으로 실패시키면 로그인 상태가 유지되고 백오프 뒤 복구된다. 서버 커밋 뒤 응답을 잃고 네트워크가 100초 뒤 돌아오면 로그아웃 없이 복구된다. 130초 뒤 돌아오면 재로그인 대화상자가 뜨고 보낼 큐가 남아 있다. 401로 실패시키면 모든 탭이 로그인 화면으로 간다.

**예상 효과**: 탭을 오래 두었다가 돌아와도 별도 조작 없이 화면이 이어진다. 일시적인 네트워크 장애나 서버 재시작 때문에 로그아웃되지 않는다. "가끔 메시지가 안 온다"는 유형의 재현이 어려운 장애가 없어진다.

**모던 웹 근거**
- [MDN — 401 Unauthorized](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/401): 401 응답은 "재인증하면 다시 시도할 수 있다"는 의미다. 401 → refresh → 1회 재시도 흐름의 근거다.
- [MDN — Page Visibility API](https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API), [MDN — Document: visibilitychange 이벤트](https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilitychange_event): 백그라운드 탭은 타이머가 지연되거나 묶여 실행될 수 있다. 다시 보일 때(`visibilityState === "visible"`) 토큰 남은 시간을 점검하는 근거다.
- [MDN — Window: online 이벤트](https://developer.mozilla.org/en-US/docs/Web/API/Window/online_event): 브라우저가 네트워크에 다시 붙었다는 신호다. 특정 서버에 닿는다는 보장은 아니므로 **재시도 신호**로만 쓰고, 실제 복구 여부는 refresh와 소켓 연결 결과로 판단한다.
- [web.dev — Back/forward cache](https://web.dev/articles/bfcache), [MDN — Window: pageshow 이벤트](https://developer.mozilla.org/en-US/docs/Web/API/Window/pageshow_event): 뒤로/앞으로 캐시에서 복원된 페이지(`event.persisted`)는 JS 상태가 그대로 살아 있으므로, 복원 시에도 토큰과 소켓 상태를 다시 확인해야 한다.
- [web.dev — Implement error handling when using the Fetch API](https://web.dev/articles/fetch-api-error-handling), [MDN — AbortSignal.timeout()](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout_static): 네트워크 오류와 HTTP 오류를 나눠 처리하고, 요청마다 타임아웃을 거는 방법.

### B. 실시간 전송

#### B1. 메시지 전송 멱등성과 재전송 UX — 난이도 중, **P0**

**문제점**
- `message:send`에는 클라이언트가 만든 식별자가 없다. 10초 타임아웃(`ChatInput.tsx:30`) 뒤에도 서버에서는 이미 저장되었을 수 있는데, 사용자에게는 "이력을 새로고침해 주세요"라고만 안내한다. 사용자가 다시 보내면 **같은 메시지가 두 번 저장된다**.
- 낙관적 표시가 없어서 느린 회선에서는 버튼만 비활성화된 채 기다리게 된다. 한 번에 한 건만 보낼 수 있다(`pending`).
- 연결이 끊긴 상태에서 보내면 바로 거절되고, 나중에 보낼 큐가 없다. 서버의 `SESSION_SETUP_PENDING` 주석은 "클라이언트가 큐에 넣고 다시 시도한다"고 하지만 실제 클라이언트에는 큐가 없다(`apps/api/src/ws/socket.ts:186` 부근). 계약과 구현이 어긋나 있다.

**개선 내용**
1. **스키마(멱등 키)**: 멱등 키는 `Message`가 아니라 **별도 테이블** `MessageSendKey(senderId, clientId, messageId, createdAt)`에 두고 `(senderId, clientId)`를 기본 키로 한다. 메시지 INSERT와 같은 트랜잭션에서 넣고, 7일이 지난 행은 정리한다(C6의 정리 작업과 같은 주기).
   - 별도 테이블로 두는 이유: 중장기 연구(PR #2)는 `Message`를 `createdAt` 기준 월별 Range 파티셔닝하는 안을 담고 있다. [PostgreSQL의 파티션 테이블](https://www.postgresql.org/docs/current/ddl-partitioning.html)에서는 유니크 제약에 파티션 키 열이 모두 들어가야 하므로 `Message`에 `(senderId, clientId)` 유니크를 걸 수 없다. 처음부터 파티션하지 않는 테이블로 분리해 두면 DB를 바꿀 때 멱등 키를 다시 설계하지 않아도 된다. 파티셔닝을 채택할지는 H1·C7의 DB 전환 결정에서 함께 정하고, 이 테이블은 어느 쪽이든 그대로 쓴다.
2. **스키마(방 내 순번)**: `Room.lastSeq Int`와 `Message.seq Int`를 추가하고, 메시지 저장 트랜잭션에서 `lastSeq`를 1 올려 그 값을 `seq`로 쓴다. SQLite에서는 `@@unique([roomId, seq])`로 보조 검증을 한다. 파티션을 도입하면 유니크 제약을 `(roomId, seq, createdAt)`으로 바꾸고, 순번이 겹치지 않는다는 보장은 `lastSeq` 증가가 맡는다. 기존 메시지는 방별 `(createdAt, id)` 순서로 순번을 채운다.
3. **프로토콜**: `message:send { roomId, text, clientId }`. 서버는 같은 `(senderId, clientId)`가 이미 있으면 **기존 행으로 ack하고, 그 행을 다시 브로드캐스트한다**. 클라이언트는 메시지 id로 중복을 걸러내므로 다시 보내도 안전하다. 그래서 "저장은 됐는데 브로드캐스트 전에 오류가 나거나 프로세스가 죽은" 경우, 보낸 사람이 재전송하면 다른 수신자에게도 전달된다.
4. **수신자 공백 탐지와 재동기화 계약**: 보낸 사람이 재전송하지 않을 수도 있다(탭을 닫은 경우 등). 그래서 수신 쪽에도 독립된 복구 경로를 둔다.
   - 클라이언트는 방마다 마지막으로 받은 `seq`를 기억한다. `message:new`의 `seq`가 기대값보다 크면 공백으로 보고 `GET /rooms/:id/messages?afterSeq=<seq>`(B2의 1번 API) 조회로 빈 구간을 채운다. B1은 1단계, B2는 2단계이므로 **이 조회 API는 B1과 함께 1단계에 먼저 넣는다**. 공백 크기별 처리는 B2의 "공백 처리 기준"을 따른다. 2단계의 B2는 여기에 `session:ready` 순서 보장과 재연결 시 전체 refetch 대체를 더한다.
   - **마지막 메시지가 빠진 경우**: 순번 공백 탐지는 뒤따르는 메시지가 와야 동작한다. 발신자는 ack를 받았으니 재전송하지 않고, 수신 탭이 연결된 채 화면에 보이고 있고 뒤따르는 메시지도 없으면 재연결이나 `visibilitychange` 같은 신호도 생기지 않는다. 이 경우 공백 탐지만으로는 마지막 메시지가 **무기한 빠진다**. 그래서 다른 이벤트에 의존하지 않는 **주기적 고수위 비교**를 둔다.
     - 클라이언트는 소켓이 연결되어 있고 문서가 보이는 동안 **30초마다** `sync:heads`를 보낸다(ack 응답). 서버는 그 사용자가 속한 방들의 `Room.lastSeq`를 한 번의 조회로 돌려준다.
     - 받은 `lastSeq`가 그 방의 로컬 마지막 `seq`보다 크면 `afterSeq` 조회로 채운다. 문서가 숨겨져 있는 동안에는 보내지 않고, 다시 보이는 순간 바로 한 번 보낸다. 재연결과 F2의 "다시 연결됨" 시점에도 한 번 보낸다.
     - 그래서 연결과 화면이 유지되는 상태에서 마지막 메시지의 브로드캐스트가 실패해도, 최대 30초(+ 조회 시간) 안에 복구된다. 비용은 보이는 클라이언트당 30초에 DB 조회 1회다. C4의 안 읽음 수 갱신에도 같은 응답을 쓸 수 있다.
     - 프로세스가 죽은 경우에는 모든 소켓이 다시 연결되므로 B2 동기화로 복구된다.
   - 브로드캐스트에서 예외가 나도 ack는 보내고, 실패는 로그와 지표로 남긴다(G3).
   - 단일 프로세스에서는 **순번 공백 탐지 + 주기적 고수위 비교 + 재연결 동기화**의 세 경로를 함께 쓴다. 공백 탐지만으로는 충분하지 않다. 여러 인스턴스로 확장해 브로드캐스트가 외부 어댑터를 거치게 되면, 트랜잭션 outbox(같은 트랜잭션에 발행 레코드를 쓰고 별도 작업자가 발행)를 H1에서 검토해 지연 상한을 30초보다 줄인다.
5. **클라이언트 보낼 큐**: 메시지를 `clientId`(UUID)와 함께 즉시 목록에 "전송 중"으로 표시한다. ack를 받으면 서버 행으로 바꾸고, 실패하면 "다시 보내기 / 삭제"를 보여준다. 재연결과 `SESSION_SETUP_PENDING`이면 큐를 자동으로 다시 보낸다. 큐는 메모리에 둔다(IndexedDB 영속화는 2단계 이후 별도 결정).
6. `message:new`로 내 메시지가 먼저 도착하면 `clientId`로 낙관적 항목과 맞춰 하나로 합친다.
7. **테스트(성공 조건)**
   - 같은 `clientId`로 두 번 보내면 행은 1개이고, 두 ack의 메시지 id가 같다.
   - 저장 직후 브로드캐스트 단계에서 예외를 주입하면 다른 수신자는 그 메시지를 실시간으로 받지 못한다. 그러나 보낸 사람이 재전송하면 받고, 재전송하지 않아도 다음 메시지가 왔을 때 순번 공백을 탐지해 조회로 받는다. 어느 경우든 화면에는 정확히 한 번 나타난다.
   - **마지막 메시지 유실**: 수신 탭을 연결된 채 보이는 상태로 두고, 마지막 메시지의 브로드캐스트에 예외를 주입한다. 발신자는 재전송하지 않고 뒤따르는 메시지도 없다. 수신자는 30초(가짜 시계) 안의 `sync:heads`로 그 메시지를 정확히 한 번 받는다.
   - **조회 스냅샷 뒤 저장 + 발송 실패**: 수신자의 `afterSeq` 조회가 DB를 읽은 직후에 메시지를 저장하고 그 브로드캐스트를 실패시킨다. 조회 결과에도 실시간 수신에도 없지만, 다음 `sync:heads`에서 공백이 드러나 정확히 한 번 받는다.
   - 저장 직후 서버 프로세스를 종료하고 다시 띄우면, 다시 연결한 수신자가 B2 동기화로 그 메시지를 받는다.
   - 완료 기준: 위 세 경우 모두 수신 누락 0건, 복구 지연은 30초 + 조회 1회 이내.

**예상 효과**: 중복 메시지가 사라지고, 연결이 살아 있는 동안 입력한 메시지는 잃지 않는다. 브로드캐스트가 실패해도 수신자가 순번 공백, 30초 주기 고수위 비교, 재연결 동기화 중 하나로 메시지를 되찾는다(마지막 메시지도 30초 안에). 체감 전송 지연이 거의 0이 된다. **범위의 한계**: 보낼 큐는 메모리에 있으므로, 아직 전송되지 않은 메시지는 탭을 닫거나 새로고침하면 사라진다. 이를 막으려면 아래 IndexedDB 영속화를 따로 결정해야 한다.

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
1. API: `GET /rooms/:id/messages?afterSeq=<seq>&limit=100`을 추가한다. B1의 방 내 순번으로 정방향 조회하고 `hasMore`를 함께 준다. 같은 경로에 역방향 조회를 더한다. `beforeSeq=<seq>`를 주면 그보다 작은 순번 중 최신 `limit`건을, `afterSeq`와 `beforeSeq`를 모두 생략하면 그 방의 최신 `limit`건을 돌려준다(결과는 어느 쪽이든 오름차순). 증분 동기화의 기준 커서는 `afterSeq`이고, 역방향 조회는 큰 공백에서 최신 구간을 먼저 받는 데만 쓴다.
2. **구독이 준비된 뒤에 조회한다.** 서버는 연결 뒤 비동기로 방에 가입한다(`socket.ts:101-139`). 가입이 끝나기 전에 증분 조회를 끝내면, 조회 뒤부터 가입 완료 전까지 저장된 메시지는 조회에도 실시간 수신에도 잡히지 않는다. 그래서 순서를 아래처럼 고정한다.
   1. 서버는 `validated = true`가 되는 순간(모든 `conversation:` 방 가입과 최종 세션 검사가 끝난 뒤) 그 소켓에 `session:ready { rooms: [{ roomId, lastSeq }] }`를 보낸다.
   2. 클라이언트는 `session:ready`를 받기 전에는 동기화를 시작하지 않는다. 받은 순간부터 그 방의 `message:new`를 버퍼에 모은다.
   3. 아래 3번의 절차로 조회한다. 가입이 조회보다 먼저 끝났으므로, 조회가 DB를 읽은 뒤 저장된 메시지는 **브로드캐스트가 성공하면** 실시간으로 버퍼에 들어온다. 조회 결과와 버퍼를 `seq`로 합치고 중복을 지운 뒤 화면에 반영한다.
   4. 합친 뒤에도 `seq`에 빈 곳이 있으면 그 구간을 한 번 더 조회한다. 브로드캐스트가 실패해 빈 곳이 드러나지 않는 경우(마지막 메시지)는 B1의 30초 주기 `sync:heads`가 메운다.
3. **조회 절차와 공백 크기별 방향**: L = 캐시의 마지막 `seq`, H = `session:ready`(또는 `sync:heads`)가 알려 준 그 방의 `lastSeq`로 둔다. H는 그 시점에 **고정한 스냅샷**이고, 공백 크기 G = H − L을 계산해 조회 방향과 경계 위치를 정하는 데만 쓴다.
   - **G ≤ 500 — 정방향**: `afterSeq=L`부터 100건씩, 마지막으로 받은 `seq`를 다음 `afterSeq`로 넘기며 `hasMore`가 거짓이 될 때까지 받는다. 조회의 끝은 H로 자르지 않는다. H를 읽은 뒤 `pending` 방에 있던 동안 저장된 메시지(`seq` > H)도 같이 받기 위해서다. 요청 수는 `ceil(G / 100)`회이고, 그 사이 새 메시지가 많이 쌓인 경우에만 1회 늘 수 있다.
   - **G > 500 — 역방향으로 최신부터**: 정방향으로 5회 받으면 공백 중 **가장 오래된** 500건이 오므로, 최신 500건을 약속하려면 방향을 바꿔야 한다. 첫 요청은 `afterSeq`와 `beforeSeq` 없이 최신 100건을 받는다. H+1이 아니라 "최신"부터 받는 이유는 정방향과 같다(`seq` > H인 메시지가 실시간으로 오지 않았을 수 있다). 이어서 받은 것 중 가장 작은 `seq`를 `beforeSeq`로 넘겨 4회 더 받는다. 모두 5회이고, 그 결과 H−499 ~ H(와 그 뒤의 새 메시지)가 채워진다. 캐시의 과거 페이지는 버리지 않고, L과 H−499 사이에 "여기 사이에 메시지가 더 있습니다" 경계를 둔다.
   - **경계 복구**: 사용자가 경계까지 스크롤하면 `beforeSeq`(경계 위쪽의 가장 작은 `seq`)로 100건씩 역방향으로 받다가, L+1에 닿으면 경계를 지운다. 요청 수는 `ceil((G − 500) / 100)`회다.
   - 조회 중 실시간으로 도착한 메시지(`seq` > H)는 2번의 버퍼에 쌓였다가 같은 `seq` 정산으로 합쳐진다.
   - **공백 처리 기준(문서 전체에서 이 정의를 쓴다)**
     | 공백 크기 | 재연결 직후 요청 수 | 재연결 직후 화면 상태 |
     | --- | --- | --- |
     | 0~100건 | 정방향 1회 | 공백이 모두 채워진다. |
     | 101~500건 | 정방향 `ceil(G / 100)`회(최대 5회) | 공백이 모두 채워진다. |
     | 501건 이상 | 역방향 5회(최신부터) | 최신 500건이 채워지고, 그보다 오래된 나머지 앞에 경계가 표시된다. 나머지는 경계까지 스크롤할 때 역방향 `ceil((G − 500) / 100)`회로 받는다. |
   - **"누락 0건"의 뜻**: 경계 표시 없이 빠진 메시지가 0건이라는 뜻이다. 501건 이상일 때 경계 뒤에 남은 구간은 누락이 아니라 "아직 받지 않은 구간"으로 본다. 그 구간도 경계까지 스크롤하면 빠짐없이 채워져야 한다.
4. 대안이나 보완으로 Socket.IO의 `connectionStateRecovery`를 켤 수 있다. 다만 B3에서 재인증 방식을 바꾸기 전에는 서버가 끊는 경우(`io server disconnect`)가 복구 대상이 아니므로, 1~3번을 기본으로 한다.
5. 증분 병합으로 바꾼 뒤에는 refetch와 병합 사이 경합을 막던 버퍼 장치(`pendingLive`, `bufferingHistory` 등)를 위의 `seq` 기반 정산으로 대체할 수 있는지 다시 검토한다.
6. **테스트(성공 조건)**: 다음 네 경우에 각각 메시지를 저장하고, 모든 경우에 그 메시지가 화면에 정확히 한 번 나타나야 한다. (a) 연결 직후, `session:ready` 전 (b) `session:ready` 직후, 조회 시작 전 (c) 조회 응답을 기다리는 중. (d) 조회가 DB를 읽은 직후 저장하고 브로드캐스트를 실패시킨 경우(B1의 `sync:heads`로 30초 안에 받음). 공백이 100건, 250건이면 정방향 1회, 3회로 모두 채워진다. **600건 사례**(L = 1000, H = 1600, 조회 중 새 메시지 2건 도착): 최신부터 역방향 5회로 1101~1600을 받고, 새 메시지 1601~1602는 버퍼에서 합쳐진다. 1000과 1101 사이에 경계가 표시된다. 경계까지 스크롤하면 `beforeSeq=1101`로 1회 더 받아 1001~1100을 채우고 경계가 사라진다. 요청은 모두 6회이고 누락은 0건이다.

**예상 효과**: 재연결 비용이 O(불러온 페이지 수)에서 O(빈 구간)으로 줄고, 구독 준비와 조회 사이의 누락이 구조적으로 사라진다. 이력 병합 코드도 단순해진다.

**모던 웹 근거**
- [web.dev — Virtualize large lists with react-window](https://web.dev/articles/virtualize-long-lists-react-window): 긴 목록은 보이는 부분만 렌더링한다. 지금 쓰는 Virtuoso의 접근과 같은 원리이며, 불러온 페이지가 늘수록 재요청 비용만 남는다는 점을 보여준다.
- [web.dev — How large DOM sizes affect interactivity](https://web.dev/articles/dom-size-and-interactivity): DOM 크기가 커질수록 상호작용 지연이 늘어난다. 공백이 클 때 한 번에 받는 양에 상한(5페이지)을 두고 나머지는 경계 스크롤로 미루는 근거다.
- [MDN — overflow-anchor](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/overflow-anchor), [web.dev — Cumulative Layout Shift (CLS)](https://web.dev/articles/cls): 위쪽에 이력을 붙일 때 스크롤 위치가 튀지 않도록 하는 스크롤 앵커링과, 예상치 못한 레이아웃 이동을 재는 지표.

#### B3. 토큰 만료 때마다 소켓을 끊는 구조 → 연결 중 재인증 — 난이도 중, P1

**문제점**
- 핸드셰이크 토큰의 만료 시각에 서버가 연결을 끊는다. 결국 활성 사용자는 15분마다 연결 해제 → 재핸드셰이크 → 방 재가입(DB 조회 4회 이상) → 이력 refetch를 겪는다.
- 끊긴 사이에 도착한 메시지는 B2의 refetch로만 메워진다.

**개선 내용**
- 클라이언트→서버 이벤트 `auth:refresh { token }`을 추가한다. 서버는 새 토큰을 검증하고 `sub`와 계열이 같은지 확인한 뒤 `socket.data.sessionId`와 `expiresAt`을 바꾸고 만료 타이머를 다시 건다. 연결은 유지한다.
- `AuthContext`가 refresh에 성공하면 `connectSocket()` 대신 이 이벤트를 보낸다. 만료 타이머는 갱신하지 못한 소켓만 끊는 안전장치로 남긴다.
- 핸드셰이크에서 JWT 페이로드를 직접 base64로 다시 파싱하는 부분(`socket.ts:69`)은 `jwtVerify`가 이미 검증한 `exp`를 `verifyAccessToken`이 반환하게 바꿔 없앤다.
- **브로드캐스트와 재인증의 경합.** 지금의 브로드캐스트는 수신 소켓의 `sessionId`를 모아 DB를 비동기로 조회한 뒤, 그 결과를 소켓의 **현재** `sessionId`와 비교한다(`socket.ts:265-280`). 그 사이에 `auth:refresh`가 `sessionId`를 바꾸면, 새 세션 id는 조회 결과에 없으므로 유효한 소켓이 끊긴다. 해결 순서는 다음과 같다.
  1. **E1을 먼저 적용한다.** E1 이후의 브로드캐스트는 `await` 없이 방 단위 `emit` 한 번으로 끝나고, 세션 id로 DB를 조회하지 않으므로 이 경합이 생기지 않는다.
  2. B3를 E1보다 먼저 배포해야 한다면, 브로드캐스트가 수집 시점의 `(socket, sessionId)` 쌍을 스냅샷으로 들고 가서 그 스냅샷 id로 판정한다. 판정 시점에 소켓의 `sessionId`가 스냅샷과 다르면, 그 소켓은 `auth:refresh`에서 새 세션이 이미 검증되었으므로 끊지 않고 보낸다.
  3. `auth:refresh` 처리 순서: 새 토큰 검증 → DB에서 새 세션이 유효하고 `familyId`가 같은지 확인(`await`) → **동기 구간에서** 폐기 레지스트리(`isFamilyRevoked`)를 다시 확인한 뒤 `sessionId`, `expiresAt`, 만료 시각 버킷(E1)을 한꺼번에 바꾼다. 다시 확인했을 때 폐기되었으면 소켓을 끊는다. 계열이 다르면 거부하고 끊는다.
- **테스트(성공 조건)**: (a) 브로드캐스트의 DB 조회가 대기하는 동안 `auth:refresh`로 세션을 바꿔도 그 소켓은 끊기지 않고 메시지를 받는다(E1 전 스냅샷 방식에서). (b) 다른 계열의 토큰으로 `auth:refresh`를 보내면 거부되고 연결이 끊긴다. (c) `auth:refresh`의 DB 확인 중에 계열이 폐기되면 소켓이 끊기고 그 뒤 메시지를 받지 않는다. (d) 1시간 동안 `auth:refresh`만으로 재연결 없이 수신이 이어진다.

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

**결정(P2 구현)**: 현재 스키마에는 `User.deletedAt`도 계정 삭제 기능도 없으므로 가장 작은 경로인 `senderId` nullable + `onDelete: SetNull`을 택했다(마이그레이션 `20261205090000_message_sender_set_null`, `senderId` 인덱스 추가). 정책은 대화 보존 우선이다. 응답 계약(`senderId`, `sender`는 non-null)은 유지하고, 삭제된 작성자는 `{ id: "deleted-user", username: "탈퇴한 사용자" }`로 직렬화한다. 개인정보 삭제 요구(본문 삭제·익명화 범위)는 계정 삭제 엔드포인트를 설계할 때 정하며, 이번 변경은 엔드포인트를 만들지 않는다.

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
| `message:send` | 사용자별 토큰 버킷: 용량(버스트) 10, 초당 5개 보충. 버킷이 비면 ack `RATE_LIMITED`와 `retryAfterMs`. |
| `POST /rooms` | 사용자별 시간당 10건. |
| `POST /register` | IP별 시간당 5건. |
| `POST /refresh` | 계열별 분당 10건. |
| 로그인 | 기존 `username:IP` 제한에 더해 **계정별** 실패 누적(예: 15분에 20회)을 두고, 넘으면 점진적으로 지연시킨다. |

- 모든 429에 `Retry-After`를 붙인다. 클라이언트는 남은 시간을 안내한다.
- argon2 연산은 동시 실행 수에 상한을 둔다(세마포어). 그래야 가입이나 로그인 폭주가 다른 요청을 굶기지 않는다.
- **완료 기준(테스트)**: 토큰 버킷은 "초당 N건 이상은 거부"가 아니라 **순간 버스트와 지속 처리량**을 따로 제한한다. 그래서 두 가지를 나눠 검증한다(가짜 시계 사용).
  - 버스트: 버킷이 가득 찬 상태에서 한꺼번에 10건을 보내면 10건 모두 성공하고, 11번째는 `RATE_LIMITED`이며 `retryAfterMs`는 200ms 이하다.
  - 지속 처리량: 초당 5건으로 60초 동안 보내면 거부가 0건이다. 초당 10건으로 10초 동안(100건) 보내면 성공은 10 + 5×10 = 60건(±1)이고, 나머지 40건은 거부된다.
  - REST 제한(`/rooms`, `/register`, `/refresh`, 로그인 계정별)은 한도까지 성공하고, 한도 + 1번째가 `429`와 `Retry-After`를 받는다. 창이 지나면 다시 성공한다.

**예상 효과**: 혼자서도 서비스를 마비시킬 수 있는 경로가 막힌다.

**모던 웹 근거**
- [MDN — 429 Too Many Requests](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/429), [MDN — Retry-After](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Retry-After): 제한을 넘으면 429와 `Retry-After`(초 또는 HTTP 날짜)를 돌려주는 것이 표준 계약이다. 소켓 ack의 `retryAfterMs`도 이 의미에 맞춘다.

#### D2. 로그인 시간차로 사용자명 존재 여부 노출 — 난이도 하, P2

**문제점**: 없는 사용자이면 argon2 검증을 건너뛰고 바로 반환한다(`auth.service.ts:36`). 응답 시간 차이로 계정이 있는지 알아낼 수 있다. 가입 API의 409로도 알 수 있으므로 영향은 제한적이지만, 로그인 쪽 차이는 비용 없이 없앨 수 있다.

**개선 내용**: 사용자가 없을 때도 고정된 더미 해시로 `verifyPassword`를 실행해 응답 시간을 맞춘다. 가입 쪽 노출은 기획상 감수하는 것으로 결정하고 문서에 남긴다.

**예상 효과**: 자동화된 계정 수집 비용이 커진다.

#### D3. 쿠키 기반 엔드포인트의 Origin 검증 — 난이도 하, P2

**문제점**: `/refresh`와 `/logout`의 CSRF 방어는 `SameSite=Strict`에만 기대고 있다. 같은 사이트에 속한 다른 서브도메인이나 오래된 브라우저 환경에서는 이 방어가 약해진다. CORS가 막는 범위도 요청 종류에 따라 다르다.
- **단순 요청**(본문이 없거나 폼 형식이고 사용자 정의 헤더가 없는 POST): preflight 없이 **실제 요청이 서버까지 가서 처리된다**. CORS는 응답을 읽지 못하게 할 뿐이다. 웹 클라이언트는 액세스 토큰이 없을 때 `/refresh`를 본문 없이 보내고(`api.ts`), `/logout`도 본문이 필요 없으므로 이 경우에 해당할 수 있다. 회전이나 로그아웃 같은 부수 효과는 CORS로 막히지 않는다.
- **preflight 대상 요청**(`Authorization` 헤더나 JSON `Content-Type`이 붙은 경우): preflight가 실패하면 브라우저가 실제 요청을 보내지 않는다. 이 경우에는 CORS가 요청 자체를 막는다.

**개선 내용**: 쿠키를 읽는 엔드포인트(`/refresh`, `/logout`)에 아래 정책을 적용한다. `Sec-Fetch-Site`는 출처 문자열이 아니라 요청 출처와 대상의 **관계 값**(`same-origin`, `same-site`, `cross-site`, `none`)이다. 그래서 출처를 정확히 알 수 있는 `Origin`을 먼저 보고, `Sec-Fetch-Site`는 보조로만 쓴다.

**두 검증의 차이와 한계**

| 구분 | `Origin` 검증 | `Sec-Fetch-Site` 검증 |
| --- | --- | --- |
| 값 | 요청을 시작한 문서의 출처 문자열(`https://app.example.com`) 또는 `null` | 요청 출처와 대상의 관계: `same-origin`, `same-site`, `cross-site`, `none` |
| 할 수 있는 일 | 허용 목록과 **정확히** 비교할 수 있다. 같은 사이트의 다른 서브도메인도 구별한다. | 출처를 몰라도 "같은 출처에서 왔는가"를 판단할 수 있다. 허용 목록을 관리할 필요가 없다. |
| 한계 | 요청 종류에 따라 붙지 않을 수 있다(GET 내비게이션 등). 샌드박스 iframe, `data:` URL, 일부 리디렉션에서는 `null`이 되어 출처를 알 수 없다. | `same-site`는 등록 가능한 도메인만 같다는 뜻이라 **어느 서브도메인인지 알 수 없다**. 오래된 브라우저는 보내지 않는다. 브라우저가 아닌 클라이언트도 보내지 않는다. |
| 위조 | 브라우저에서는 페이지 스크립트가 바꿀 수 없다(금지 헤더). 브라우저 밖 클라이언트는 아무 값이나 보낼 수 있지만, 그 경우 피해자의 쿠키가 없으므로 CSRF가 성립하지 않는다. | `Origin`과 같다. |

**조합 기준(우선순위 순)**: 판정은 위에서부터 처음 맞는 규칙 하나로 끝난다.
1. `Origin`이 있고 `null`이 아니면 **`Origin`만으로** 판정한다. 허용 목록에 있으면 허용, 없으면 거부한다. 이때 `Sec-Fetch-Site`는 **보지 않는다**. 예를 들어 웹이 `https://app.example.com`, API가 `https://api.example.com`이면 정상 요청의 `Sec-Fetch-Site`는 `same-site`이고, 웹과 API의 등록 가능한 도메인이 다르면 `cross-site`다. 허용 목록에 있는 출처라면 두 경우 모두 허용한다.
2. `Origin`이 `null`이면 거부한다.
3. `Origin`이 없으면 그때만 `Sec-Fetch-Site`를 보고, `same-origin`일 때만 허용한다. `same-site`, `cross-site`, `none`이면 거부한다.
4. 두 헤더가 모두 없으면 거부한다.

즉 `Origin`이 허용된 출처임을 보이거나, `Origin`이 없을 때 `Sec-Fetch-Site`가 같은 출처임을 보여야 통과한다. 판정할 수 없으면 거부한다(fail-closed). 아래 표는 이 기준을 경우별로 펼친 것이다.

| 요청 헤더 상태 | 판정 |
| --- | --- |
| `Origin`이 있고 허용 목록(`CORS_ORIGINS`, 스킴·호스트·포트 정확히 일치)에 있음 | 허용(`Sec-Fetch-Site`가 `same-origin`, `same-site`, `cross-site` 중 무엇이든) |
| `Origin`이 있지만 허용 목록에 없음 | 403 `ORIGIN_REJECTED`(`Sec-Fetch-Site`가 `same-origin`이어도) |
| `Origin: null`(샌드박스 iframe, `data:` URL, 일부 리디렉션 등) | 403 `ORIGIN_REJECTED` |
| `Origin` 없음, `Sec-Fetch-Site: same-origin` | 허용 |
| `Origin` 없음, `Sec-Fetch-Site`가 `same-site`, `cross-site`, `none` | 403. `same-site`만으로는 어느 서브도메인에서 왔는지 구별할 수 없으므로 허용하지 않는다. |
| 두 헤더 모두 없음 | 403. 최신 브라우저는 이 엔드포인트들로 가는 `fetch` POST에 `Origin`을 붙이므로, 두 헤더가 모두 없으면 브라우저가 아닌 클라이언트로 본다. 앞으로 모바일 같은 다른 클라이언트가 생기면 쿠키가 아닌 별도 인증 경로를 둔다. |

- 거부 응답의 오류 코드 `ORIGIN_REJECTED`는 A2에서 **인증 거부**로 분류한다(재시도해도 결과가 같다).
- 테스트: 위 표의 행마다 요청을 만들어 판정을 확인한다. 규칙 1의 조합은 따로 확인한다.
  | `Origin` | `Sec-Fetch-Site` | 기대 |
  | --- | --- | --- |
  | 허용 목록에 있음 | `same-origin` / `same-site` / `cross-site` / 없음 | 모두 허용 |
  | 허용 목록에 없음 | `same-origin` / `same-site` / `cross-site` / 없음 | 모두 403 |
  | `null` | `same-origin` | 403 |
  | 없음 | `same-origin` | 허용 |
  | 없음 | `same-site` / `cross-site` / `none` / 없음 | 모두 403 |
- 허용 목록에 `http://localhost:5173`만 있을 때 `http://127.0.0.1:5173`은 거부되어야 한다(G1의 같은 출처 구성과 함께 확인).

**예상 효과**: 배포 도메인 구성이 바뀌어도 CSRF 방어가 유지된다.

**모던 웹 근거**
- [MDN — Cross-site request forgery (CSRF)](https://developer.mozilla.org/en-US/docs/Web/Security/Attacks/CSRF): `SameSite` 쿠키는 CSRF 방어의 한 겹일 뿐이며, Origin 검사나 Fetch Metadata 같은 추가 방어를 함께 권한다.
- [MDN — Origin 헤더](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Origin), [MDN — Sec-Fetch-Site](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Sec-Fetch-Site): 검사할 두 헤더의 정의. `Origin`은 출처 문자열(또는 `null`)이고, `Sec-Fetch-Site`는 `same-origin`/`same-site`/`cross-site`/`none` 중 하나인 관계 값이다. 둘 다 브라우저가 붙이는 금지 헤더라 페이지 스크립트가 바꿀 수 없다.
- [web.dev — Protect your resources from web attacks with Fetch Metadata](https://web.dev/articles/fetch-metadata): `Sec-Fetch-*` 헤더로 리소스 격리 정책을 만드는 방법과 예시 코드.
- [web.dev — SameSite cookies explained](https://web.dev/articles/samesite-cookies-explained), [web.dev — Understanding "same-site" and "same-origin"](https://web.dev/articles/same-site-same-origin): "same-site"는 등록 가능한 도메인 기준이라 서브도메인끼리는 같은 사이트로 취급된다. 문제점에 적은 서브도메인 위험의 근거다.
- [MDN — CORS](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS), [MDN — CORS: preflight 요청](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS#preflighted_requests): 단순 요청은 preflight 없이 서버에서 처리되고 CORS는 응답 읽기만 막는다. preflight 대상 요청은 preflight가 실패하면 실제 요청이 전송되지 않는다. 본문 없는 `/refresh`·`/logout`에 Origin 검증이 필요한 이유다.

#### D4. 보안 응답 헤더와 CSP — 난이도 하, P1 _(모던 웹 가이드 보완 항목)_

**문제점**
- API는 Hono `secureHeaders`를 쓰고 있지만(`apps/api/src/app.ts:19`) 기본 설정이라 **Content-Security-Policy가 없다**. 웹 문서(`index.html`)를 내려주는 쪽은 배포 방식이 정해지지 않아 보안 헤더 설정 자체가 없다.
- 모아는 사용자가 입력한 텍스트를 다른 사용자 화면에 그리는 앱이다. 지금은 React의 자동 이스케이프가 유일한 XSS 방어선이다. 링크 미리보기, 마크다운, 첨부 같은 기능이 붙으면 위험이 커진다. XSS가 한 번 성공하면 메모리에 있는 액세스 토큰을 가져가거나 사용자 대신 메시지를 보낼 수 있다.
- `index.html`에 테마 초기화용 인라인 스크립트가 있어서, CSP를 넣을 때 `'unsafe-inline'`을 허용하는 쉬운 길로 빠지기 쉽다.
- 클릭재킹 방지(`frame-ancestors`)와 HSTS도 웹 문서 응답에는 보장되지 않는다.

**개선 내용**
- 웹 문서 응답에 **strict CSP**를 적용한다. 빌드 결과에는 인라인 테마 스크립트 하나와 Vite가 만든 외부 모듈 스크립트(`<script type="module" src="/assets/index-*.js">`, `<link rel="modulepreload">`, 동적 `import()` 청크)가 있다. 이 둘을 모두 허용하는 방식은 배포 형태에 따라 하나를 고른다.
  - **정적 호스팅(기본안, hash 기반)**: 빌드 단계의 Vite 플러그인이 `index.html`을 후처리한다. 엔트리의 `<script type="module" src>`를 "`script` 요소를 만들어 `src`를 넣는" 작은 인라인 로더로 바꾸고, 테마 스크립트와 로더 두 개의 SHA-256 해시를 계산해 헤더 설정 파일에 써 넣는다. 정책은 `script-src 'sha256-<테마>' 'sha256-<로더>' 'strict-dynamic'`이다. `'strict-dynamic'` 때문에 해시로 신뢰된 로더가 넣은 엔트리 모듈과, 그 모듈이 불러오는 청크까지 신뢰가 이어진다. 이 방식은 web.dev strict CSP 가이드가 정적 사이트에 권하는 구성이다. 정적 import, `modulepreload`, 동적 `import()`가 대상 브라우저(Chrome, Firefox, Safari 최신 2개 버전)에서 모두 허용되는지는 Report-Only 단계에서 확인한다.
  - **서버가 `index.html`을 응답마다 만들 수 있는 경우(nonce 기반)**: 응답마다 새 nonce를 만들고 Vite의 `html.cspNonce` 설정으로 생성되는 모든 `script`·`link` 태그에 nonce 자리를 넣은 뒤, 응답 시 실제 값으로 바꾼다. 정책은 `script-src 'nonce-<값>' 'strict-dynamic'`이다. 테마 스크립트에도 같은 nonce를 붙인다.
  - 두 방식 모두 `object-src 'none'`, `base-uri 'none'`을 함께 둔다. 오래된 브라우저 대비로 `'unsafe-inline' https:`를 뒤에 붙일 수 있다(해시나 `'strict-dynamic'`을 이해하는 브라우저는 무시한다). `connect-src`에는 API와 소켓 출처만 넣는다(G1의 `VITE_API_ORIGIN`과 같은 값).
- **`frame-ancestors`의 적용 범위**: 이번 항목은 **메인 앱 문서**(로그인, 방 목록, 방 화면)에만 `frame-ancestors 'none'`을 적용해 인증 화면과 대화 화면의 클릭재킹을 막는다. 중장기 연구(PR #2)에 있는 외부 사이트 iframe 임베드 위젯은 이 정책과 충돌하므로, 임베드를 도입할 때는 **전용 응답**(예: `/embed/*` 경로나 별도 서브도메인)을 따로 둔다. 그 응답에만 고객사별 허용 출처를 `frame-ancestors`에 넣고, 메인 앱의 쿠키·refresh 경로는 임베드 응답에서 쓰지 않는다(`SameSite=Strict` 쿠키는 제3자 iframe에서 어차피 전송되지 않는다). 임베드용 인증과 `postMessage` 출처 검증은 PR #2의 임베드 설계에서 정한다. 지금은 경로만 예약해 두고, 메인 앱 정책을 임베드에 맞춰 완화하지 않는다.
- 처음에는 `Content-Security-Policy-Report-Only`로 배포해 위반을 수집하고, 정리한 뒤 강제 모드로 바꾼다.
- **완료 기준**
  - 메인 앱의 모든 문서 응답에 CSP, HSTS, `X-Content-Type-Options`, `Referrer-Policy`, COOP 헤더가 있다(E2E에서 응답 헤더를 확인).
  - Report-Only로 7일 동안 운영하는 동안 앱 자체 리소스에서 생긴 위반이 0건이다(확장 프로그램이 만든 위반은 제외하고 분류한다).
  - 강제 모드로 바꾼 뒤 E2E 핵심 시나리오(로그인, 방 입장, 전송, 과거 이력 불러오기, 테마 전환)에서 `securitypolicyviolation` 이벤트가 0건이다.
  - 해시 목록에 없는 인라인 스크립트를 넣은 테스트 페이지에서는 스크립트가 실행되지 않는다.
  - 메인 앱 문서를 다른 출처에서 iframe으로 열면 차단된다.
- 함께 둘 헤더: `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Cross-Origin-Opener-Policy: same-origin`. API는 `secureHeaders` 설정을 명시적으로 적어 기본값 변경에 휘둘리지 않게 한다.
- 헤더 값은 G1의 환경 변수 스키마에 넣어 개발과 운영에서 다르게 줄 수 있게 한다.

**예상 효과**: XSS가 생겨도 스크립트 실행과 외부 전송이 막혀 피해 범위가 줄어든다. 클릭재킹과 HTTPS 강등을 막는다.

**모던 웹 근거**
- [web.dev — Mitigate cross-site scripting (XSS) with a strict CSP](https://web.dev/articles/strict-csp): nonce·hash 기반 strict CSP 구성법과 Report-Only로 단계적으로 도입하는 절차.
- [web.dev — Security headers quick reference](https://web.dev/articles/security-headers): CSP, HSTS, X-Content-Type-Options, COOP 등 권장 보안 헤더 한눈에 보기.
- [MDN — Content-Security-Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy), [MDN — CSP: script-src](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/script-src), [MDN — CSP: frame-ancestors](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors): 지시어별 정의. `script-src`의 해시·nonce·`'strict-dynamic'` 동작과, `frame-ancestors`로 클릭재킹을 막는 방법(응답마다 허용 출처를 다르게 줄 수 있다).
- [MDN — Element: securitypolicyviolation 이벤트](https://developer.mozilla.org/en-US/docs/Web/API/Element/securitypolicyviolation_event): E2E에서 CSP 위반을 잡는 데 쓰는 이벤트.
- [Vite — Shared options (`html.cspNonce`)](https://vite.dev/config/shared-options): nonce 기반 방식에서 생성 태그에 nonce 자리를 넣는 설정.
- [MDN — Strict-Transport-Security](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Strict-Transport-Security), [MDN — X-Content-Type-Options](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/X-Content-Type-Options), [MDN — Cross-Origin-Opener-Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cross-Origin-Opener-Policy): 각 헤더의 의미와 권장 값.
- [web.dev — Referer and Referrer-Policy best practices](https://web.dev/articles/referrer-best-practices): `strict-origin-when-cross-origin`을 기본 Referrer-Policy로 권하는 근거.

### E. 성능

#### E1. 전송 경로의 중복 DB 조회와 브로드캐스트 비용 — 난이도 중, P1

**문제점**: 메시지 한 건을 처리하는 데 다음이 필요하다.
1. 세션 조회 → 2. 멤버십 조회 → 3. 트랜잭션 안에서 세션을 다시 조회하고 INSERT → 4. `fetchSockets()`로 방의 모든 소켓 수집(`socket.ts:260`) → 5. 그 소켓들의 세션 일괄 조회(`socket.ts:266`) → 6. 소켓마다 개별 `emit`.

폐기는 이미 두 경로로 처리된다. `session:<familyId>` 방 단위의 `disconnectSockets`와 프로세스 내 레지스트리(`isFamilyRevoked`)다. 그래서 5번 DB 일괄 조회는 같은 일을 두 번 하는 셈이다. 방 인원이 N명이면 메시지마다 O(N) 객체를 할당하고 IN 쿼리를 날린다. 개별 `emit`이라 Socket.IO의 방 브로드캐스트 최적화(패킷 한 번 인코딩)도 쓰지 못한다.

다만 지금 코드는 발송 직전에 수신자마다 세 가지를 확인한다(`socket.ts:252-285`). (1) 설정이 끝난 소켓인지(`validated`) (2) 액세스 토큰이 만료되지 않았는지 (3) 세션이 DB와 폐기 레지스트리 양쪽에서 살아 있는지. 또 소켓은 `conversation:` 방에 먼저 가입하고, 그 뒤 최종 세션 검사를 마치고 나서야 `validated = true`가 된다(`socket.ts:136-154`). 따라서 단순히 "방 전체에 `emit`"으로 바꾸면 가입은 했지만 검증이 끝나지 않은 소켓, 만료 타이머가 늦게 도는 소켓, 비동기 제거가 끝나지 않은 폐기 소켓에도 메시지가 갈 수 있다. 개선안은 이 세 경계를 **동기적으로 갱신되는 제외 방**으로 옮겨서 같은 보장을 유지한다.

**개선 내용**
- **제외 방 세 가지**: 기본 in-memory adapter에서 `join`/`leave`와 `io.to().except().emit()`은 `await` 없이 동기적으로 처리된다. 이 성질을 이용해, 발송 직전에 하던 수신자별 확인을 아래 방 소속으로 바꾼다.
  | 제외 방 | 들어가는 시점 | 나오는 시점 | 대체하는 기존 확인 |
  | --- | --- | --- | --- |
  | `pending` | `connection` 직후, 다른 어떤 방보다 먼저 | `setupConnection`의 가입 후 검사(`postJoin`)를 통과하고 `validated = true`로 바꾸는 **같은 동기 구간** | `target.data.validated` |
  | `revoked` | 폐기를 결정하는 순간. `markFamilyRevoked()` 바로 다음 줄, 같은 동기 구간에서 `io.in("session:<familyId>").socketsJoin("revoked")` | 나오지 않는다(이어서 연결을 끊는다) | 세션 일괄 조회 + `isFamilyRevoked` |
  | `exp:<버킷>` | 연결과 `auth:refresh`(B3) 때. 버킷은 `ceil(expiresAt / 10초)` | `auth:refresh`로 만료 시각이 바뀌면 옛 버킷에서 나와 새 버킷으로 들어간다(같은 동기 구간) | `now < target.data.expiresAt` |
- **발송 순서**: 트랜잭션 커밋(`await`) → 아래가 **하나의 동기 구간**: 현재 시각으로 이미 시작된 만료 버킷 목록 계산 → `io.to("conversation:<roomId>").except(["pending", "revoked", ...지난 만료 버킷]).emit("message:new", result)` → `ack`. 확인과 `emit` 사이에 `await`가 없으므로, `emit` 전에 결정된 폐기는 반드시 반영되고 `emit` 뒤에 결정된 폐기는 "폐기 전에 보낸 메시지"가 된다. 이것은 지금의 F01 경계와 같다.
- **만료 처리**: 만료 버킷은 시작 시각 기준으로 제외하므로 실제 만료보다 최대 10초 **일찍** 차단된다(안전한 방향). 만료 타이머가 이벤트 루프 지연으로 늦게 돌아도, 발송 시점의 시계로 제외하므로 만료된 소켓은 받지 못한다. 정상 클라이언트는 만료 1분 전에 `auth:refresh`(B3)로 버킷을 옮기므로 일찍 차단되는 경우는 갱신에 실패한 소켓뿐이다. 만료 타이머는 연결을 정리하는 용도로 남긴다.
- **실패 처리**: 저장 뒤 `emit`에서 예외가 나도 ack는 보내고 로그를 남긴다. 받지 못한 수신자는 B1의 순번 공백 탐지, 30초 주기 `sync:heads`, B2 재동기화 중 하나로 메시지를 받는다. `pending`에 있는 동안 저장된 메시지는 B2의 `session:ready` → 증분 조회로 받는다. 그래서 **E1과 B2는 같은 릴리스로 배포한다**(4절). 1단계에서 이미 들어간 `sync:heads`가 안전망이므로, 배포 사고로 E1만 먼저 나가더라도 `pending` 중 메시지는 30초 안에 복구된다.
- **E1 릴리스 테스트**: `pending` 상태에서 저장된 메시지가 `session:ready` 뒤 증분 조회로 정확히 한 번 들어온다. B2 클라이언트를 끈 상태(E1 서버만)에서는 같은 메시지가 `sync:heads`로 30초 안에 들어온다.
- 전송할 때 세션 확인은 트랜잭션 안의 1회만 남기고, 멤버십 확인도 같은 트랜잭션에서 처리한다. 결과적으로 메시지당 DB 왕복이 5회에서 2회(트랜잭션 1회 + 커밋)로 줄고, 브로드캐스트는 O(1) 호출이 된다.
- **전제와 한계**: 이 보장은 방 조작이 동기적인 단일 프로세스 in-memory adapter에서만 성립한다. Redis adapter처럼 방 조작이 비동기가 되면 성립하지 않으므로, 그때는 H1에서 발송 시점 검증이나 outbox를 다시 설계한다. 이 전제를 코드 주석과 H1 표에 남긴다.
- **테스트(성공 조건)**
  - 폐기·전송 경합: 폐기 결정과 전송을 무작위 순서로 1,000회 섞어 실행한다. `markFamilyRevoked`가 `emit` 호출보다 먼저 실행된 경우 폐기된 소켓이 받은 메시지가 0건이다.
  - 검증 경계: `setupConnection`을 가입 직후와 `postJoin` 검사 중에 멈춰 둔 상태에서 보낸 메시지는 그 소켓에 0건 전달된다. `validated` 이후에는 모두 전달되고, 멈춰 있던 동안의 메시지는 `session:ready` 뒤의 증분 조회로 정확히 한 번 받는다.
  - 만료 지연: 가짜 시계로 만료 타이머를 30초 늦춰도, `expiresAt`이 지난 소켓이 받은 메시지는 0건이다.
  - DB 왕복: Prisma 쿼리 이벤트로 세었을 때 메시지당 2회 이하다.
  - 기존 통합 테스트(로그아웃, 재사용 시 소켓 끊김)가 모두 통과한다.

**예상 효과**: 처리량이 늘고 지연이 줄며, 소켓 코드가 단순해진다.

#### E2. 인증된 REST 요청마다 세션 조회 — 난이도 하, P2

**문제점**: `requireAuth`는 JWT를 검증한 뒤 매번 `Session`을 조회한다. 즉시 폐기를 보장하려는 의도는 맞지만, 액세스 토큰 수명이 15분이라 비용 대비 이득이 작다.

**개선 내용**: 먼저 프로세스 내 폐기 레지스트리(`isFamilyRevoked`)를 확인하고, DB 조회는 짧은 TTL(예: 30초) LRU 캐시로 바꾼다. 폐기 이벤트가 생기면 캐시도 무효화한다. 단, 여러 인스턴스로 확장하면 레지스트리 공유가 필요하므로 H1과 함께 결정한다.

**예상 효과**: 읽기 위주 API의 DB 부하가 절반 수준으로 준다.

**구현 결정(이 단계)**: 아래 경계가 모두 보존되므로 캐시를 켠다. 하나라도 깨지면 켜지 않는다.

- **구조**: `requireAuth`는 JWT 검증 뒤 `isAccessSessionLive`(`lib/session.ts`)를 호출한다. 캐시는 `lib/sessionCache.ts`의 `SessionCache`로, `Session` 행의 `userId`·`familyId`·`expiresAt`만 담은 **최대 5,000개 LRU, TTL 30초**다. TTL 상한은 30초이며 생성자가 이를 넘는 값을 거부한다. 폐기·만료·계정 불일치로 거절된 답은 캐시하지 않는다.
- **시계는 둘로 나눈다**: 기간(TTL 30초, 조회 예산)은 **단조 시계**(`performance.now()`)로 재고, 세션의 절대 만료(`Session.expiresAt`)는 **벽시계**(`Date.now()`)와 비교한다. NTP 보정, 일시 정지한 VM의 재개, 수동 변경 같은 벽시계 이동은 단조 시계를 움직이지 못하므로 항목 수명을 늘리거나 조회 나이를 줄일 수 없다. 두 시계는 `SessionCache` 생성 옵션(`monotonic`, `wallClock`)으로 주입할 수 있고, 인가 함수는 항상 캐시의 시계를 쓴다.
- **나이는 조회 시작부터 센다**: 항목의 수명은 DB 조회가 **시작된 단조 시각** + 30초까지다. 조회가 늦게 끝났다고 새 TTL을 주지 않는다(29초 걸린 조회의 항목은 1초만 남는다). 캐시 적중이 수명을 늘리지도 않는다. 벽시계가 뒤로 가도(조회 시작 전으로 돌아가지 않더라도 중간에 지연되어 실제 경과가 30초 이상이어도) 항목은 실제 30초를 넘기지 않는다.
- **예산을 다 쓴 조회는 통과시키지 않는다(fail closed)**: 조회가 끝났을 때 시작부터 단조 시계로 30초 이상 지났으면(벽시계가 그동안 뒤로 갔거나 느리게 가도 마찬가지) 그 긍정 결과로 요청을 허용하지 않고, 아무것도 저장하지 않는다. `requireAuth`는 이것을 **`503 SERVICE_UNAVAILABLE` + `Retry-After: 5`** 로 답한다. 세션에 대한 판정이 아니므로 401이 아니다(401이면 클라이언트가 refresh를 거쳐 로그인 화면으로 갈 수 있다). **요청 안에서 다시 조회하지 않는다.** 느려진 DB에 재조회를 더하면 부하만 늘리기 때문이고, 클라이언트의 재시도가 곧 제한된 두 번째 시도다. 부정 결과(폐기·만료·없음·계정 불일치)는 아무리 늦게 와도 그대로 거절이다. 거절은 언제나 안전하다.
- **DB 오류**: 조회가 예외를 던지면 그대로 전파되어 `500 INTERNAL_ERROR`다. 캐시된 답으로 대신 허용하지 않는다. 다만 캐시가 유효한 30초 동안은 조회가 필요 없으므로 그 사이의 DB 장애는 요청에 영향이 없다(가용성이 늘고, 이 동안에도 폐기는 위 규칙대로 즉시 반영된다).
- **즉시 폐기(이 프로세스가 결정한 폐기)**: `markFamilyRevoked`가 폐기를 결정하는 **같은 동기 구간**에서 그 계열의 캐시 항목을 모두 지운다(기록용 DB 쓰기보다 앞). 또한 `RevocationStore`를 **캐시 적중 때마다** 다시 확인하므로 캐시 무효화가 빠져도 폐기된 계열은 통과하지 못한다.
- **DB 조회 중 폐기**: 조회가 끝난 직후, 같은 동기 구간에서 `RevocationStore`를 다시 확인한다. 조회가 시작된 뒤 폐기가 결정되었다면 읽은 행이 폐기 전 상태여도 거절한다. 조회 중에 무효화가 한 번이라도 일어났으면(세대 번호가 바뀜) 그 결과는 답에는 쓰되 캐시에는 넣지 않는다.
- **만료**: 항목은 세션의 `expiresAt`보다 오래 살지 않는다. 적중 때마다, 그리고 조회가 끝난 직후 벽시계의 현재 시각과 `expiresAt`을 비교한다(벽시계가 앞으로 튀면 더 일찍 끝난다). 여기에 **조회 시작 당시 `expiresAt`까지 남은 시간**을 단조 시계의 상한으로 결합한다: 항목의 단조 마감은 조회 시작 + min(30초, 그때 남은 시간)이고, 조회 중 실제 경과 시간이 그 남은 시간 이상이면 벽시계가 뒤로 가서 `expiresAt`이 멀어 보여도 거절한다. 그래서 벽시계 보정으로 만료된 세션의 수명이 부당하게 늘어나지 않는다. 항목이 사라진 뒤의 다음 조회는 DB와 그 시점의 벽시계로 판정한다(캐시가 없을 때와 같다).
- **높은 부하**: (1) 조회가 느려져도 오래된 답으로 통과시키지 않는다(위 fail closed). (2) 캐시는 최대 5,000개라 메모리가 늘지 않고, 가득 차면 가장 오래 안 쓴 항목부터 나간다. (3) 같은 세션의 동시 미스는 각자 조회한다(요청 합치기 없음). 캐시 전과 같은 부하 상한이고 늘지는 않는다. (4) 계열 무효화는 항목 전체를 훑지만(최대 5,000개) 폐기는 드물다.
- **프로세스 밖 갱신 지연(수용)**: 이 프로세스 밖에서 일어난 변경(다른 인스턴스, 수동 SQL)은 **최대 30초** 늦게 보인다. 단일 프로세스 전제(H1)에서는 모든 폐기 경로(`rotateSession`의 재사용 감지, `revokeRefreshToken`)가 이 프로세스 안에서 표식을 거치므로 이 지연은 생기지 않는다. 여러 인스턴스로 가기 전에는 캐시를 없애거나 `RevocationStore` 공유와 함께 무효화를 공유해야 한다. 캐시를 끄는 설정값은 없다(`env.ts`는 E3 소유라 건드리지 않았다).
- **소켓은 이 캐시를 쓰지 않는다**: 핸드셰이크, `setupConnection`, 전송 트랜잭션, `auth:refresh`는 E1 폐기 경계 위에 있으므로 지금처럼 DB를 직접 읽는다. E2는 REST 경로만 바꾼다.
- **테스트(성공 조건)**
  - 단위(`sessionCache.unit.test.ts`, 합성 시계): TTL 30초 초과 거부, TTL 경과·세션 만료 시 제외, LRU 한도, 계열 무효화. 29초 걸린 조회의 항목은 조회 시작 후 30초에 사라지고, 30초 걸린 조회는 저장하지 않으며, 벽시계 이동(뒤로 가기, 느리게 가기, 앞으로 튀기)과 무관하게 항목은 단조 시계로 30초, 또는 조회 시작 당시 남은 시간을 넘기지 않으며 절대 만료는 벽시계로 지켜진다. 느린 조회도 같다(벽시계가 뒤로 가거나 5초만 가도 단조 30초면 거절, 벽시계가 한 시간 앞으로 튀어도 빠른 조회는 거절하지 않음). 단조·벽시계 구현을 바꾸는 변이 4종이 모두 실패한다. 적중 시 레지스트리 재확인(캐시 무효화 없이도 거절). 조회 중 폐기·만료·다른 계열 무효화. 예산 소진 시 `SessionCheckUnavailableError`·재조회 없음(조회 1회)·저장 없음·다음 요청 정상 복구. 느린 조회의 부정 결과는 일반 거절. 조회 예외는 그대로 전파. 시드 PRNG로 조회 지연(0~60초)을 500번 섞어, 지연이 30초 미만일 때만 허용되고 항목이 조회 시작 후 30초에 사라진다. 요청·조회·폐기 순서를 300번 섞어, 폐기가 결정된 뒤 시작했거나 그때 조회 중이던 요청이 하나도 통과하지 않는다.
  - 통합(`session-cache.integration.test.ts`, `Date`와 `performance`만 합성, 벽시계 이동은 `Date`만 움직여 재현): 같은 토큰 5회 요청에 세션 조회 1회. 캐시된 토큰이 로그아웃 직후, refresh 토큰 재사용으로 계열이 폐기된 직후 바로 401. 조회가 멈춘 사이 로그아웃이 끝나면 그 요청은 401이고 항목은 캐시되지 않는다. `expiresAt`이 TTL보다 가까우면 그 시각에 401. 프로세스 밖에서 쓴 폐기는 30초 안에 반영된다. 조회가 30초 걸리면 503·`Retry-After: 5`이고 저장되지 않는다. 29초 걸린 조회는 시작 후 30초에 다시 조회한다. 벽시계를 한 시간 되돌려도 캐시 항목은 실제 30초(또는 남은 만료 시간)에 사라지고, 조회 중 벽시계가 한 시간 되돌아간 30초짜리 조회는 503이다. DB 오류는 캐시가 만료된 뒤 500이다.
  - 기존 폐기·소켓·경합 테스트가 모두 통과한다.
- **효과 측정**: "DB 부하 절반"은 측정하지 않았다. 테스트가 확인하는 것은 반복 요청에서 세션 조회가 1회로 줄어든다는 점이다.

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
- `db.ts`는 `DATABASE_URL`이 반드시 `apps/api/dev.db` 절대경로와 같아야 한다고 강제한다(`db.ts:21`). Prisma CLI 설정 `app/apps/api/prisma.config.ts:7-10`도 같은 검사를 해서, 값이 다르면 설정을 불러오는 단계에서 예외를 던진다. 그래서 다른 DB 파일, 테스트 DB, 운영 경로를 쓸 수 없고, 임시 DB에 `prisma migrate deploy`를 돌릴 수도 없다.
- 그 결과 통합 테스트가 **개발 DB를 그대로 쓰고** `afterAll`에서 행을 지운다. 테스트가 실패하거나 중단되면 데이터가 남고, 개발 중에 테스트를 돌리면 로컬 데이터와 섞인다.
- CORS와 Socket.IO origin(`constants.ts`), 웹의 API 주소(`api.ts`, `socket.ts`)가 `localhost`로 고정되어 있다. 쿠키에 `secure: true`가 고정되어 있어 HTTPS가 아닌 사설 IP 환경에서는 동작하지 않는다.

**개선 내용**
- API: `zod`로 환경 변수 스키마를 만든다(`DATABASE_URL`, `CORS_ORIGINS`(목록), `COOKIE_SECURE`, `PORT`, `JWT_*`). 경로 일치 검사는 개발 모드의 경고로 낮춘다.
- 웹: `import.meta.env.VITE_API_ORIGIN`을 쓰고, 개발에서는 Vite proxy(`/api`, `/socket.io`)로 같은 출처를 만든다. 이렇게 하면 `localhost`와 `127.0.0.1`을 섞었을 때 쿠키가 갈라지는 문제도 함께 사라진다.
- **두 곳의 경로 검사를 함께 고친다.** `db.ts`와 `prisma.config.ts`의 "`dev.db`와 같아야 한다" 검사를 없애고, 대신 공통 규칙으로 바꾼다. `DATABASE_URL`은 필수이고 `file:` 스킴이어야 하며, 개발 모드에서 기본값과 다르면 경고만 출력한다. `prisma.config.ts`의 `datasource.url`은 지금처럼 `env("DATABASE_URL")`을 쓰므로, 검사만 바꾸면 CLI도 임시 DB를 가리킬 수 있다.
- **테스트용 임시 DB 절차**(Vitest `globalSetup`)
  1. `os.tmpdir()` 아래에 `moa-test-<uuid>/test.db` 경로를 만들고 `DATABASE_URL=file:<절대경로>`를 `process.env`에 넣는다. Prisma 클라이언트를 import하기 전에 해야 한다.
  2. 같은 환경 변수로 `prisma migrate deploy`를 자식 프로세스로 실행한다(`prisma.config.ts`가 이 값을 그대로 쓴다).
  3. 테스트 파일들은 이 DB를 공유하되, 각 테스트가 자기가 만든 사용자와 방만 쓰도록 이름에 무작위 접미사를 붙인다. 병렬 실행이 필요하면 워커마다 1~2단계를 따로 한다.
  4. `globalTeardown`에서 Prisma 연결을 닫고 임시 디렉터리를 지운다. 중단되어 남은 디렉터리는 다음 실행이 덮어쓰지 않으므로 개발 DB에는 영향이 없다.
  - 확인: 테스트를 실행한 전후로 `dev.db`의 수정 시각과 행 수가 바뀌지 않는다.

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
- 통합(API): 동시 refresh(A1), 멱등 전송(B1), rate limit(D1), `afterSeq` 증분 조회(B1·B2).
- 배치: 위 단위·통합 테스트는 각각 해당 항목(A1, B1, D1, B2 등)과 **같은 PR, 같은 단계**에 넣는다(4절의 테스트 배치 원칙). 실행 순서는 4절의 "회귀 테스트 실행 순서"를 따른다. 이 항목에서 별도로 남는 일은 E2E 확장과 접근성 자동 점검이다.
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
| E1의 제외 방(`pending`, `revoked`, `exp:*`) | Socket.IO 방(동기 조작 전제) | 외부 adapter에서는 방 조작이 비동기가 되어 "발송 전에 결정된 폐기는 반드시 반영"이라는 보장이 깨진다. 발송 시점 검증이나 outbox를 다시 설계해야 한다. |

**개선 내용**: 지금 당장 확장할 필요는 없다. 다만 (1) 이 전제를 README와 설계 문서에 명시하고, (2) 위 네 가지를 인터페이스(`RevocationStore`, `RateLimitStore`, `Broadcaster`)로 감싸 메모리 구현을 기본으로 둔다. 확장할 때는 Redis 구현과 `@socket.io/redis-adapter`로 갈아 끼운다. DB 전환(C7)과 같은 시점에 결정한다.

**예상 효과**: 확장할 때 고쳐야 할 범위가 인터페이스 구현 교체로 한정된다.

**구현 범위(이 단계)**: Redis와 다중 인스턴스는 도입하지 않는다. 경계만 인터페이스로 나누고 메모리 구현을 기본으로 둔다.

| 인터페이스 | 위치 | 기본 구현 | 대체하는 상태 |
| --- | --- | --- | --- |
| `RevocationStore` (`mark`/`commit`/`rollback`/`isRevoked`) | `lib/revocationStore.ts` | `InMemoryRevocationStore` | `lib/session.ts`의 폐기 계열 레지스트리. `markFamilyRevoked` 등 기존 함수는 이 저장소 위의 얇은 진입점으로 남는다. |
| `RateLimitStore` (`messageSend`, `roomCreate`, `register`, `refresh`, `loginAttempt`, `cspReport`, `loginFailures`) | `lib/rateLimit.ts` | `createInMemoryRateLimitStore()`, 프로세스 전역 `rateLimits` | 한도 저장소 전부. **로그인 시도 한도는 동작을 바꾸지 않았다.** 계속 `hono-rate-limiter`(고정 60초 창, 5회, `RateLimit-*`·`Retry-After`)가 세고, 그 카운터 저장소(`MemoryStore`)만 라이브러리의 `Store` 인터페이스로 `RateLimitStore.loginAttempt`에 두었다. `Store`는 비동기 구현(Redis 등)을 이미 허용한다. 의존성 추가는 없다. |
| `Broadcaster` (`excludeFamily`/`restoreFamily`/`disconnectFamily`, `joinConversation`/`leaveConversation`/`dropConversation`, `emitPublic`/`emitToConversation`) | `lib/realtime.ts`(인터페이스), `ws/broadcast.ts`(Socket.IO 구현) | `createSocketBroadcaster(io)` | `getRealtimeServer()` 전역. REST 핸들러와 세션 코드는 `getBroadcaster()`로만 소켓에 닿는다. 서버를 붙이지 않으면 모든 메서드가 아무 일도 하지 않는다. |

- **동기 계약**: 세 인터페이스의 메서드는 모두 **호출이 돌아온 시점에 효과가 적용되어 있어야** 한다. E1의 "발송 전에 결정된 폐기는 반드시 반영" 보장은 `markFamilyRevoked`의 `excludeFamily`(방 조작)와 이어지는 `emit`이 같은 동기 구간에 있다는 사실에서 나온다. 외부 adapter(`@socket.io/redis-adapter`)에서는 다른 인스턴스에 붙은 소켓의 방 조작이 메시지로 전달되어 호출 시점에 적용되지 않으므로, 구현만 갈아 끼우는 것으로는 이 계약을 지킬 수 없다. 그때는 발송 시점 검증이나 outbox를 다시 설계한다. 인터페이스와 코드 주석에 같은 전제를 적었다.
- **in-memory 기본값과 한계**: 세 구현 모두 프로세스 메모리에 있고, 한도는 인스턴스마다 따로 센다(N개면 N배 완화). 폐기 사실도 다른 인스턴스에 전해지지 않는다. 그래서 지금은 인스턴스를 한 개만 띄운다(README "배포 메모").
- **소켓 서버 내부는 그대로**: `message:new` 발송(`emitNow`)과 `exp:*` 버킷 관리는 소켓 서버 자체(`ws/socket.ts`)에 남는다. 이 경계는 Redis 도입 때 `Broadcaster`가 아니라 소켓 서버 설계에서 다룬다.
- **테스트(성공 조건)**
  - `RevocationStore`: 표식만 있어도 폐기로 보고, 마지막 시도가 롤백되면 풀리며, 다른 시도가 커밋한 폐기는 느린 시도의 롤백으로 지워지지 않는다(F01).
  - `Broadcaster`: `excludeFamily` 직후 같은 동기 구간의 `emitPublic`이 그 계열에 전달되지 않고, `restoreFamily` 뒤에는 전달된다. 대화방 가입·탈퇴·삭제가 `emitToConversation` 수신자를 바꾸고, 서버가 없으면 호출이 아무 일도 하지 않는다.
  - `RateLimitStore`: 한도가 서로, 그리고 프로세스 전역 저장소와 독립이다. 로그인 시도 한도는 `login-rate-limit.integration.test.ts`가 **기존 동작을 그대로** 고정한다: 고정 60초 창(첫 시도부터), 모든 응답의 `RateLimit-Policy`/`-Limit`/`-Remaining`/`-Reset`, 429의 `Retry-After`와 본문, 창이 끝나는 순간 다섯 번이 한꺼번에 복구되는 경계. 슬라이딩 창으로 바꾸면 이 테스트가 실패한다. 계정별 실패 지연도 그대로다.
  - 기존 폐기·소켓·한도 통합 테스트가 모두 통과한다.

---

## 4. 실행 계획(제안)

**추정의 전제**: 웹과 API를 모두 다루는 개발자 1명이 전담하고, 리뷰어 1명이 PR마다 검토한다. 각 단계 끝에 스테이징 배포 1회와 회귀 확인(자동 테스트 + 두 브라우저 수동 시나리오)을 하며, 그 시간도 기간에 넣었다. 운영 배포는 단계마다 1회다. 기간은 이 전제에서의 대략적인 추정이며 ±50% 정도 차이가 날 수 있다. 사람이 늘거나 배포 절차가 바뀌면 다시 추정한다.

**테스트 배치 원칙**: G4의 테스트는 4단계에 몰아 두지 않는다. 인증과 실시간 경로를 바꾸는 항목은 **그 항목의 테스트를 같은 PR에 넣어야 완료**로 본다. 각 항목의 "테스트(성공 조건)"이 그 기준이다. 4단계에 남는 G4는 E2E 확장과 접근성 자동 점검뿐이다.

**회귀 테스트 실행 순서**: 모든 PR은 CI에서 아래 순서로 테스트를 돌린다. 앞 단계가 실패하면 뒤 단계는 실행하지 않는다. 뒤로 갈수록 느리고 원인을 찾기 어려운 테스트이므로, 싼 테스트에서 먼저 걸러낸다.

| 순서 | 묶음 | 내용 | 통과 조건 |
| --- | --- | --- | --- |
| 1 | 정적 검사 | 타입 검사(`tsc`), 린트 | 오류 0 |
| 2 | 단위 | `messageOrder`(`planLiveMerge`, `isNewerMessage`), 토큰 버킷(D1), `seq` 병합·공백 판정(B1·B2), Origin 판정 표(D3), refresh 오류 분류(A2) | 전부 통과 |
| 3 | API 통합: 기존 회귀 | 지금 있는 통합 테스트 8개(인증, 폐기 경합, F01 등). 새 테스트보다 **먼저** 돌려, 기존 방어가 깨졌는지를 따로 드러낸다. | 전부 통과 |
| 4 | API 통합: 신규 | 이번 단계까지 들어간 항목의 테스트(A1 동시 refresh, D1 제한, B1 멱등·공백, B2 `afterSeq` 등). 앞 단계에서 추가된 테스트도 **누적해서** 모두 돌린다. | 전부 통과 |
| 5 | 소켓 경합 | E1·B2·B3의 경합 테스트. 가짜 시계와 고정 시드로 시나리오마다 1,000회 반복한다. | 1회라도 실패하면 실패. 불안정한 테스트를 재시도로 통과시키지 않는다. |
| 6 | E2E | Playwright 두 브라우저 컨텍스트: 핵심 흐름, 탭 두 개, 오프라인 후 복구, (3단계부터) CSP 위반 0건, (4단계) 접근성 자동 점검 | 전부 통과 |

- 3~5번은 G1의 임시 DB에서 돌고, 실행이 끝난 뒤 `dev.db`가 바뀌지 않았는지 확인한다.
- **기준선**: 1단계의 첫 작업인 G1 PR에서 기존 테스트 8개를 임시 DB로 옮겨 모두 통과시킨 상태를 기준선으로 삼는다. 그 뒤의 모든 PR은 이 기준선과 그때까지 추가된 테스트를 모두 통과해야 한다.
- **단계 끝**: 스테이징에 배포한 뒤 1~6번을 한 번 더 돌리고, README의 "두 브라우저로 확인" 수동 시나리오를 거친 다음 운영에 배포한다.

| 단계 | 묶음 | 목표 | 완료 기준 |
| --- | --- | --- | --- |
| 1단계 (2~3주) | G1 → A1 → A2 → D1 → F1 → B1(+ `afterSeq` 조회 API, `sync:heads`) (+ 각 항목의 테스트) | 정상 사용 중의 강제 로그아웃·멈춤·남용·중복 전송 제거 | 테스트는 임시 DB를 쓰고 `dev.db`를 건드리지 않는다. 같은 refresh 쿠키로 동시 요청 2건, 5건을 보내도 모두 같은 쿠키를 받고 세션이 유지된다. 서버 커밋 뒤 응답을 잃어도 단절이 100초 이내면 로그아웃 없이 복구되고, 그보다 길면 재로그인 대화상자가 뜨며 보낼 큐가 남는다. refresh가 네트워크 오류나 503으로 실패해도 로그아웃되지 않는다. 30분 백그라운드 후 복귀하면 수신이 자동으로 재개된다. 전송 제한은 버스트 10건까지 성공하고 11번째가 거절되며, 초당 5건 지속 전송은 거절 0건이다. 같은 `clientId`로 다시 보내도 행은 1개다. 브로드캐스트 실패로 생긴 순번 공백이 `afterSeq` 조회로 채워지고, 뒤따르는 메시지가 없는 마지막 메시지의 유실도 30초 주기 `sync:heads`로 복구된다. |
| 2단계 (2~3주) | [E1 + B2 같은 릴리스] → B3 → F2 → G2 → D4(Report-Only) (+ 각 항목의 테스트) | 전송 신뢰성과 실시간 효율 | 폐기·검증 전·만료 지연 경계 테스트에서 잘못 전달된 메시지가 0건이다. 메시지당 DB 왕복은 2회 이하다. 1시간 사용에 재연결 0회(네트워크 이상이 없을 때). 재연결 시 공백은 B2의 "공백 처리 기준" 표대로 채워진다(100건 이하 1회, 500건 이하 정방향 5회 이내, 그보다 크면 최신부터 역방향 5회로 최신 500건 + 경계). 경계 표시 없이 빠진 메시지는 0건이다. E1과 B2를 함께 배포한 뒤 `pending` 중 저장된 메시지도 정확히 한 번 받는다. 웹 문서 응답에 CSP가 Report-Only로 붙는다. |
| 3단계 (2~3주) | D4(강제 전환) → C1 → C6 → C7 → C2 → C3 → C4 → F3 → F5 → F7 | 방 관리와 탐색, 보안 헤더 완료 | D4의 완료 기준(Report-Only 7일 위반 0건 후 강제, E2E 위반 0건)을 충족한다. 방 상세, 나가기, 이름 변경, 삭제가 된다. 목록은 페이지 단위로 내려오고, 안 읽음 수가 보이며, 활동 순으로 정렬된다. 화면마다 문서 제목과 포커스가 바뀐다. |
| 4단계 (지속) | G4(E2E 확장·접근성 자동 점검), F4, F6, F8, D2, D3, E2, E3, C5, G3, H1 | 품질과 확장 준비 | E2E로 핵심 시나리오와 접근성을 자동 검증한다. 필드 Core Web Vitals를 수집한다. 상태 저장소를 인터페이스로 분리한다. |

- B1은 P0이므로 1단계에 넣었다. G1(임시 DB)이 있어야 멱등성 테스트를 안전하게 돌릴 수 있으므로 G1 다음에 둔다.
- E1을 B3보다 먼저 한다. E1이 브로드캐스트의 세션 일괄 조회를 없애야 B3의 세션 교체와 경합하지 않는다(B3 참고).
- **E1과 B2는 하나의 릴리스로 함께 배포한다.** E1에서 `pending` 중에 저장된 메시지는 B2의 `session:ready` → 증분 조회로만 정확하게 복구되고, B2의 `session:ready`는 E1이 `pending` 방을 해제하는 같은 동기 구간에서 보낸다. 서로 없이는 완결되지 않는다. 구현 PR은 나눌 수 있지만(E1 서버 → B2 서버·클라이언트), 운영 배포는 두 PR의 테스트가 모두 통과한 뒤 한 번에 한다. 1단계의 `sync:heads`가 그 사이의 안전망이다.
- B3는 그 릴리스 뒤에 둔다(E1이 먼저 있어야 재인증 경합이 없다).

### 마이그레이션 메모

- 스키마 변경을 한 번에 몰지 않고 단계별 마이그레이션으로 나눈다.
  - 1단계: `Session.replacedById`, `Session.graceUses`, `Session.graceStreak`, `MessageSendKey` 테이블, `Room.lastSeq`, `Message.seq`(기존 메시지는 방별 `(createdAt, id)` 순서로 채움)
  - 2단계: 스키마 변경 없음(`session:ready`, `auth:refresh`는 프로토콜 변경)
  - 3단계: `Room.createdById`, `lastMessageAt`, `memberCount`, `deletedAt`, `RoomMember.role`, `lastReadMessageId`
- `Room.createdById`, `memberCount`, `lastMessageAt`은 기존 데이터로 채운다(가장 먼저 가입한 멤버를 소유자로, 멤버 수와 마지막 메시지 시각은 집계해서).
- 소켓 프로토콜 변경(`clientId`, `seq`, `session:ready`, `auth:refresh`, 새 이벤트)은 하위 호환으로 추가한다. 서버가 `clientId`가 없는 전송도 당분간 받게 하고, 옛 클라이언트는 `seq`와 `session:ready`를 무시해도 동작하게 하면 웹과 API를 따로 배포할 수 있다.
- **DB 전환·파티셔닝과의 관계**: 중장기 연구(PR #2)의 `Message` 월별 Range 파티셔닝을 채택하면, PostgreSQL 규칙상 `Message`의 유니크 제약에는 파티션 키(`createdAt`)가 들어가야 한다. 그래서 이 문서는 멱등 키를 파티션하지 않는 `MessageSendKey`에 두고(B1), `(roomId, seq)` 유니크는 파티션 도입 시 `(roomId, seq, createdAt)`으로 바꾸도록 정했다. 파티셔닝 채택 여부는 H1·C7의 DB 전환 결정에서 정하고, 그 결정은 1단계 마이그레이션 설계를 바꾸지 않는다.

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
| [MDN — CORS: preflight 요청](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS#preflighted_requests) | D3 |
| [web.dev — Mitigate XSS with a strict CSP](https://web.dev/articles/strict-csp) | D4 |
| [web.dev — Security headers quick reference](https://web.dev/articles/security-headers) | D4 |
| [MDN — Content-Security-Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy) | D4 |
| [MDN — CSP: frame-ancestors](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors) | D4 |
| [MDN — CSP: script-src](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/script-src) | D4 |
| [MDN — Element: securitypolicyviolation 이벤트](https://developer.mozilla.org/en-US/docs/Web/API/Element/securitypolicyviolation_event) | D4 |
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

### 웹 가이드 외 참고(감사 반영 시 추가)

| 문서 | 관련 항목 |
| --- | --- |
| [Vite — Shared options (`html.cspNonce`)](https://vite.dev/config/shared-options) | D4 |
| [PostgreSQL — Table Partitioning](https://www.postgresql.org/docs/current/ddl-partitioning.html) | B1, 4절 마이그레이션 메모 |
