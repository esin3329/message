# 모아(Moa) 중장기 제품·기술 방향 연구 보고서

- **작성일**: 2026년 11월 25일
- **보완 이력**:
  - 2026년 12월 2일 — 모던 웹 가이드(`web.dev`, `MDN Web Docs`) 공식 문서 근거 보강 및 누락된 중장기 웹 플랫폼 고려 사항 5건 추가
  - 2026년 12월 2일 — PR #2 1차 감사 리뷰 반영: 세션 폐기 경계·전달 보장·현행 비용 근거 정정, PR #1 멱등성·파티셔닝 정합성 설계, iOS 26/Perspective API 최신화, `persist()` 실패 복구 및 Phase 1 선행 의존·전환 조건·인력 가정 명시
  - 2026년 12월 2일 — PR #2 재감사 리뷰 반영: 정상 Redis 환경의 Outbox 지연·검증–`emit` 경합을 차단하는 선행 펜싱·`deliverLocal()` 로컬 송신 프로토콜 수립, 마지막 메시지 `emit` 실패의 후속 이벤트 무의존 복구(`MessageOutbox` + 주기적 `lastSeq` 비교) 추가, PR #1 canonical 계약(`MessageSendKey` 7일·`Room.lastSeq`/`Message.seq`·`afterSeq` 커서·대형 공백 기준) 전면 통일, 안정 ID(`cuid()` 유지)·FK 재구축·롤백 7단계 파티션 전환 절차 구체화
  - 2026년 12월 2일 — PR #2 3차 감사 차단 이슈 반영: 배송 리스 권위를 PostgreSQL 단일 원천(`RevocationState` + `NodeDeliveryLease`)으로 통합해 폐기 노드 A만 Redis 실패·노드 B 정상 리스 갱신·Outbox 릴레이 지연 동시 발생 시에도 원자적 리스 갱신 차단으로 유한 시간 내 fail-closed 수렴 보장, 확정 불가 시 응답·송신 차단 정책 및 복합 장애 주입 테스트 추가
- **연구 범위**: 현행 구현(`README.md`, `app/README.md`, `app/apps/api/api-spec.md` 및 소스 코드)을 기반으로 한 **중장기(3~12개월+) 시장·기술 트렌드, 경쟁 포지셔닝, 확장 아키텍처, 단계별 로드맵** 제안
- **범위 제외**: 현행 MVP의 단기 결함 보완 및 즉시 개선 사항(별도 담당 트랙 — PR #1 `docs/design-improvement.md`와 선행 의존관계 연계)

---

## 핵심 요약 (Executive Summary)

**모아(Moa)**는 현재 React 19 + Vite 8(초기 JS gzip 200KB 미만, 모바일 Lighthouse 성능·접근성 0.9+)과 Hono + Prisma 7 + Socket.IO 4.8 + 회전 리프레시 쿠키 기반의 매우 깔끔하고 경량화된 실시간 공개 채팅 MVP를 갖추고 있다.

2025~2026년 웹 채팅·커뮤니티 시장은 **① 기존 대형 플랫폼의 피로감**(카카오톡 오픈채팅의 대화 휘발성·스팸/테러·개인 메신저 노출 부담, Discord의 무거운 UX·복잡한 설정, Slack의 고비용·무료 이력 제한, Matrix의 높은 진입 장벽)과 **② AI 네이티브 지식화**(Strict RAG 기반 요약·캐치업, 하이브리드 시맨틱 검색, AI 자동 모더레이션) 및 **③ 무설치 웹 접근성 + 하이브리드 모바일 확장**(PWA/Web Push + Capacitor)이라는 뚜렷한 축으로 재편되고 있다.

본 연구가 제안하는 모아의 중장기 전략은 다음 세 가지로 압축된다.

1. **추천 포지셔닝**: **"설치 없이 링크 하나로 모여, 대화가 지식으로 남는 초경량 AI 네이티브 웹 커뮤니티"**
   - 국내 오픈채팅(휘발·스팸)과 Discord/Slack(과도한 무게·비용) 사이의 공백을 겨냥한다.
   - 초기 타깃(Beachhead)은 스터디·IT/개발·창작자·행사/컨퍼런스·사이드프로젝트 커뮤니티로 설정하고, 12개월+ 단계에서 웹사이트 임베드 위젯/B2B2C 행사·교육 플랜으로 수익화를 확장한다.
2. **아키텍처 진화 핵심**:
   - **DB**: SQLite(`better-sqlite3`) → **PostgreSQL** (`@prisma/adapter-pg` + PgBouncer, PR #1 1단계부터 비파티션 **`MessageSendKey`**(7일 유지)·`Room.lastSeq`/`Message.seq` 계약을 그대로 계승 → Phase 1은 비파티션 유지 후 대용량 Phase 3에서 기존 안정 ID(`TEXT`) 유지 + `createdAt` 월별 Range 파티셔닝·FK 재구축 컷오버, `PGroonga` + `pgvector` 하이브리드 검색).
   - **실시간 확장**: Socket.IO **`@socket.io/redis-streams-adapter`**(단기 재연결 보조) + **`MessageOutbox` + `afterSeq` DB 증분 재동기화·주기적 고수위(`lastSeq`) 비교**로 마지막 메시지 유실까지 포함한 종단 간 복구 범위를 명확화한다. 세션 폐기는 **PostgreSQL 단일 권위 `RevocationState`/`NodeDeliveryLease`(미반영 노드의 리스 갱신 원자적 차단) + `revocation:fence` ACK 배리어 + 각 노드의 `deliverLocal()` 로컬 송신 게이트(장애 시 fail-closed 송신 차단)**로 정상 지연 창·비대칭 Redis 분단·검증–`emit` 경합을 모두 차단한다(완전 공개 방 예외 시 `emit` 호출 $O(1)$, 실제 네트워크 팬아웃 $O(N)$ 구분).
   - **알림·미디어·다국어**: BullMQ 비동기 푸시 팬아웃(Web Push VAPID → Capacitor APNs/FCM), Cloudflare R2 Presigned URL 미디어 파이프라인(WebP/AVIF 최적화), 번들 예산(<200KB)을 지키는 컴파일 타임 i18n(`Paraglide-JS` 또는 `Lingui`) + 표준 `Intl`/CSS Logical Properties.
   - **보안/E2EE**: 공개 방은 검색·AI 요약·규제 모더레이션을 위해 E2EE 대신 **운영 인프라 계층의 전송·저장 암호화(TLS + DB/스토리지 볼륨 AES-256 암호화 적용 목표)**를 채택하고, **IETF MLS(RFC 9420)** 기반 E2EE는 12개월+ 단계의 비공개 그룹/1:1 DM 선택형 기능으로 분리한다. 웹 클라이언트 계층에서는 WebAuthn Passkey, Strict CSP + Trusted Types, Web Crypto API(`SubtleCrypto`), WebRTC Encoded Transforms, 임베드 격리(`sandbox`/`Permissions-Policy`)를 단계적으로 결합한다.
   - **모던 웹 품질 거버넌스**: `web.dev`·`MDN Web Docs` 기준에 맞춰 **CI 번들/Lighthouse 하드 게이트 구축 + 실사용자(RUM) INP ≤ 200ms 예산, 실시간 채팅 특화 웹 접근성(`role="log"`·`inert`·포커스 관리), 브라우저 스토리지 축출 대비 복구·멀티 탭 코디네이션(`BroadcastChannel`/`Web Locks`), Web Platform Baseline 기반 점진적 향상**을 전 단계 가드레일로 내재화한다.
3. **단계별 로드맵 요약**:
   - **3~6개월 (Phase 1)**: PostgreSQL·Redis Streams 기반 수평 확장 전환, 커뮤니티 기본기(스레드·리액션·읽음 커서·미디어·RBAC 모더레이션·실시간 채팅 접근성), PWA + Web Push + 게스트 프리뷰.
   - **6~12개월 (Phase 2)**: AI 차별화("30초 캐치업 요약", `PGroonga+pgvector` 하이브리드 검색, AI 자동 모더레이션), **Capacitor** 모바일 앱(iOS 네이티브 푸시 해결), 다국어(한/영/일) 및 Space-Channel 구조.
   - **12개월+ (Phase 3)**: **LiveKit SFU** 경량 음성 허들 + STT 요약, 비공개 방 선택형 **MLS E2EE**(Web Crypto/WebRTC Encoded Transforms 연계), 웹사이트 임베드 SDK·MCP/봇 생태계 및 유료화.

---

## 1. 현재 프로젝트("모아") 진단: 중장기 확장의 출발점

[`README.md`](../README.md), [`app/README.md`](../app/README.md), [`app/apps/api/api-spec.md`](../app/apps/api/api-spec.md) 및 API/웹 소스를 검토한 결과, 모아의 현재 기술 기반은 중장기 확장 관점에서 **지켜야 할 핵심 자산**과 **확장 시 반드시 해소해야 할 구조적 제약**이 명확히 구분된다.

### 1.1 현재 기술 스택 및 지켜야 할 자산

| 영역 | 현재 구성 | 중장기 전략 자산으로서의 의미 |
| --- | --- | --- |
| **웹 프론트엔드** | React 19.3, Vite 8.0, React Router 8.0, TanStack Query 5.97, React Virtuoso 4.18, Socket.IO Client 4.8.4 | **초경량 웹 성능**: 프로덕션 초기 JS gzip 실측치(`app/scripts/measure-bundle.mjs` 출력)가 로그인 96.7KB, 방 목록 100.1KB, 채팅(동적 청크 포함) 134.0KB(합계 <200KB)이며, `app/lighthouserc.cjs`에 모바일(390×844, 저속망·CPU 4배 지연) Lighthouse 성능·접근성 ≥ 0.9 검증 기준(`corepack pnpm lhci`)을 두고 있다. 현재 저장소에는 자동 CI 워크플로와 `measure-bundle.mjs`의 200KB 실패 임계치 강제가 아직 없으므로, Phase 1에서 이를 CI 하드 게이트로 승격하고 [WD1, WD2, MDN1] RUM 기반 Core Web Vitals(INP) 및 실시간 채팅 접근성 체계로 확장한다 [WD3, WD10]. |
| **API·인증** | Node.js 24.18, Hono, Zod 4, `jose`(HS256 15분 액세스 JWT + 7일 1회성 회전 HttpOnly 리프레시 쿠키), `hono-rate-limiter` | 리프레시 토큰 재사용 탐지(`Session.familyId` 단위 폐기)와 메모리 액세스 토큰 구조가 탄탄해, 추후 소셜 로그인·Passkey(WebAuthn) [WD11, MDN11]·모바일 앱 인증으로 확장할 수 있는 안전한 기반을 제공한다. |
| **데이터·실시간** | Prisma 7.10(`prisma-client` 순수 TS 런타임 + `@prisma/adapter-better-sqlite3`), SQLite, Socket.IO 4.8.4 | Prisma 7의 드라이버 어댑터 아키텍처가 이미 적용되어 있어 PostgreSQL(`@prisma/adapter-pg`) 전환 비용이 크게 절감된다. 또한 영속화 후 브로드캐스트(Persist-before-Emit) 및 커서 페이지네이션 원칙이 정립되어 있다. |

### 1.2 중장기 확장 시 구조적 제약 (코드 실측 근거)

| 위치 | 현행 구현 특성 | 수평 확장·기능 확장 시 병목 |
| --- | --- | --- |
| [`app/apps/api/src/lib/db.ts`](../app/apps/api/src/lib/db.ts) | 로컬 파일 `dev.db`(SQLite) 경로를 강제 검증 후 단일 프로세스로 접근 | 다중 API 컨테이너 간 DB 공유 불가, 동시 쓰기 증가 시 `SQLITE_BUSY` 경합, 전문 검색·벡터 인덱스 부재. |
| [`app/apps/api/src/lib/session.ts`](../app/apps/api/src/lib/session.ts) | 프로세스 내 `Map`(`revokedFamilies`)으로 세션 폐기 레이스 차단 | 멀티 인스턴스 배포 시 A 노드에서 로그아웃/토큰 재사용 폐기가 발생해도 B 노드의 메모리 맵에 전파되지 않음. |
| [`app/apps/api/src/ws/socket.ts`](../app/apps/api/src/ws/socket.ts) | ① 어댑터 없는 단일 노드 Socket.IO ② `message:send`마다 `io.in(...).fetchSockets()` + `prisma.session.findMany({ where: { id: { in: sessionIds } } })` 1회 일괄 조회 후 소켓별 개별 `emit` 수행 ③ `setupConnection`에서 가입 방 전수 순차 join | ②의 경우 방 접속자 $N$명일 때 메시지 1건마다 DB 쿼리는 `IN` 일괄 조회 1회이나, $N$에 비례하는 소켓 객체 수집·`IN` 파라미터/결과 처리·개별 `emit` 반복(방 단위 패킷 1회 인코딩 미활용) 및 $N$개 소켓 네트워크 팬아웃 비용이 발생한다. 나아가 **다중 노드로 수평 확장한 후**에는 `fetchSockets()`가 전 노드로 클러스터 소켓 조회 RPC를 팬아웃하는 추가 병목이 생긴다. |
| [`app/apps/api/src/services/room.service.ts`](../app/apps/api/src/services/room.service.ts) | `listRooms`가 모든 공개 방을 페이지네이션·필터 없이 전수 조회 | 방 수가 수천 개 이상으로 늘어나면 응답 지연 및 메모리 부담 급증. |
| [`app/apps/api/prisma/schema.prisma`](../app/apps/api/prisma/schema.prisma) | 5개 최소 모델(`User`, `Session`, `Room`, `RoomMember`, `Message`) | 역할/권한(RBAC), 공개 범위, 읽음 위치(Unread), 답장/스레드, 리액션, 파일 첨부, 신고/감사 로그, 푸시 구독, 사용자 로케일 모델 부재. |
| [`app/apps/api/src/app.ts`](../app/apps/api/src/app.ts) 외 | `hono-rate-limiter` 인메모리 기본 저장소 및 한국어 하드코딩 에러 메시지 | 노드 간 Rate Limit 미공유 및 다국어 확장 시 서버·클라이언트 메시지 분리 필요. |

---

## 2. 웹 채팅/커뮤니티 시장 및 기술 트렌드 조사 (2025–2026)

### 2.1 시장 매크로 동향

글로벌 및 국내 메시징·커뮤니티 시장은 **단순 텍스트 전달**에서 **AI 워크플로·지식 축적·관심사 기반 초경량 진입**으로 무게중심이 이동하고 있다.

- **글로벌 커뮤니티(Discord)**: 월간 활성 사용자(MAU) **2억 명 이상**, 일간 활성 사용자(DAU) **9,000만 명 이상** 규모를 유지하며, 전체 이용자의 **50% 이상이 게임 외 커뮤니티**(창작자, 스터디, 개발/AI 커뮤니티 등) 용도로 활용한다 [M1, M2].
- **엔터프라이즈 협업(Slack)**: DAU 약 **4,200만~4,700만 명**(MAU 약 7,500만~8,000만 명), 유료 고객사 **20만 곳 이상**으로, Salesforce 생태계 내에서 **AI 에이전트와 MCP(Model Context Protocol) 기반 자동 실행 계층**으로 진화 중이다 [M3, M4].
- **국내 커뮤니티 채팅 시장**: 카카오톡 오픈채팅(대중적 실시간 접근성), 네이버 오픈톡(스포츠·뉴스·콘텐츠 연동 실시간 반응), 네이버 밴드(폐쇄형·목적형 아카이빙)가 삼분하고 있으나, 오픈채팅·오픈톡의 **대화 휘발성·검색 불가·스팸/테러·악플화**와 밴드의 **폐쇄적·무거운 UX** 사이에서 구조적 불만이 누적되어 있다 [M5, M6].
- **오픈소스·데이터 주권 반등**: 상용 SaaS의 시트당 가격 상승·이력 제한(Slack) 및 플랫폼 정책/프라이버시 피로감(Discord)으로 인해 Matrix/Element, Zulip 등 개방형·자체 호스팅 대안에 대한 관심이 꾸준히 증가하고 있다 [M7, M8].

### 2.2 8대 핵심 기술 트렌드 분석

#### 1) 실시간 동기화 기술: Redis Streams, WebTransport, Local-First Sync

| 기술 패러다임 | 대표 기술 / 프로토콜 | 강점 | 한계 및 주의점 | 모아(Moa) 적용 판단 |
| --- | --- | --- | --- | --- |
| **브로커 기반 WebSocket 수평 확장** | Socket.IO 4.8 + `@socket.io/redis-streams-adapter` | 기존 `redis-adapter`(Classic Pub/Sub)의 "fire-and-forget" 한계를 보완해 Redis 서버와의 일시 단절 시 append-only 스트림(`XADD`/`XREAD`) 재개와 `connectionStateRecovery` 기반 단기 복구를 지원 [T1, T2, T8]. | 스트림 길이 제한(`maxLen` 트리밍), `maxDisconnectionDuration` 초과, 서버 강제 종료(`io server disconnect`), DB 저장 후 `emit`만 실패한 마지막 메시지(후속 이벤트 부재) 시 복구 실패 가능 → **`MessageOutbox` + `afterSeq` DB 증분 재동기화·주기적 `lastSeq` 비교** 필수 [T1, T8]. | **Phase 1 전환 조건 충족 시 채택**. 현행 Socket.IO 코드베이스를 유지하며 수평 확장하되, 종단 간 복구는 PR #1 B1·B2의 `MessageSendKey`/`afterSeq` 계약과 `MessageOutbox`·주기적 고수위 비교로 완성. |
| **차세대 전송 프로토콜** | **WebTransport** (HTTP/3 + QUIC / UDP) | TCP Head-of-Line(HOL) 블로킹 해소, 핸드셰이크 RTT 단축. MDN [WebTransport API](https://developer.mozilla.org/en-US/docs/Web/API/WebTransport_API) 기준으로 신뢰 스트림(reliable streams)과 저지연 비신뢰 데이터그램(unreliable datagrams)을 모두 지원하며, Socket.IO 4.7+ 네이티브 지원이 확산 중 [T3, T4, MDN3]. | 브라우저 지원 편차 및 일부 기업 방화벽/VPN의 UDP 차단 → 반드시 표준 [WebSocket API](https://developer.mozilla.org/en-US/docs/Web/API/WebSockets_API) 자동 폴백 병행 필요 [T4, MDN3, MDN14]. | **중장기 활성화 (Phase 2~3)**. Socket.IO 트랜스포트 옵션으로 점진 도입. |
| **Local-First Sync Engine** | Rocicorp Zero, ElectricSQL, PowerSync + 클라이언트 SQLite(WASM/OPFS) | 0ms에 가까운 즉시 전송·오프라인 읽기/쓰기, Postgres 논리 복제 기반 자동 동기화. 브라우저 [Origin Private File System(OPFS)](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system)로 로컬 DB 성능을 확보 [T5, T6, MDN6]. | WASM SQLite 로딩으로 초기 번들 증가 위험, 대형 공개 방의 권한·부분 동기화 설계 복잡도 및 브라우저 스토리지 축출(Eviction) 관리 부담 [WD7, MDN6]. | **부분 개념만 차용**. 풀 엔진 교체 대신 IndexedDB 캐시 + 오프라인 아웃박스 큐로 경량 번들(<200KB)을 유지. |
| **엣지 상태형 코디네이션** | **Cloudflare Durable Objects** (SQLite 내장) | 방(Room) 1개 = 단일 스레드 Durable Object 1개로 매핑 가능, 글로벌 저지연 엣지 WebSocket 처리 [T7]. | 특정 클라우드 벤더(Cloudflare) 종속성 및 기존 Node/Hono/Prisma 서버 구조 전면 재작성 필요. | **장기 참고 대안**. 글로벌 멀티 리전 초저지연 요구가 커질 때 게이트웨이 계층으로 검토. |

#### 2) 종단간 암호화(E2EE): IETF MLS (RFC 9420)의 표준화와 실용적 경계

- **기술 표준화 완료**: 2023년 7월 표준화된 **IETF MLS(Messaging Layer Security, RFC 9420)**는 TreeKEM 구조를 통해 기존 Signal 프로토콜의 $O(n^2)$ 그룹 키 관리 병목을 **$O(\log n)$**으로 줄이며 전방향 비밀성(FS)과 침해 후 보안(PCS)을 제공한다 [S1, S2]. Rust 기반 `OpenMLS` 등 오픈소스 구현체도 성숙했다 [S2].
- **웹 플랫폼 E2EE 구현 기반**: 브라우저 환경에서 MLS/E2EE를 구현할 때는 보안 컨텍스트(HTTPS) 전용 **[Web Crypto API(`SubtleCrypto`)](https://developer.mozilla.org/en-US/docs/Web/API/Web_Crypto_API)**의 비추출 키(`CryptoKey.extractable = false`)를 IndexedDB에 보관하고 [MDN11], 실시간 음성·영상 SFU 구간 E2EE는 **[WebRTC Encoded Transforms](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Using_Encoded_Transforms)**(`RTCRtpScriptTransform` + 전용 Web Worker)로 인코딩된 미디어 프레임을 직접 암복호화하는 표준 경로가 정립되어 있다 [MDN8]. 다만 `navigator.storage.persist()`는 브라우저 정책·휴리스틱에 따라 거부(`false`)될 수 있고 사용자가 사이트 데이터를 지우면 소실되므로 영구 보장으로 취급할 수 없으며, **사용자 패스프레이즈/복구 키 기반 암호화 키 백업 및 타 기기 재동기화 UX를 필수 전제**로 함께 설계해야 한다 [WD7, MDN6].
- **2026년 산업계 대규모 실전 배포**:
  - **Discord DAVE 프로토콜**: MLS로 키를 협상하는 음성·영상 E2EE(DAVE)를 **2026년 3월 2일 전 플랫폼 의무 적용**했다 [S3, S4].
  - **Apple·Google RCS E2EE**: GSMA Universal Profile 3.0이 MLS를 채택하며 2026년 5월 교차 플랫폼 E2EE 롤아웃이 진행되었다 [S1].
  - **Matrix**: 연합 대형 방 성능 개선을 위해 MLS 기반 전환을 진행 중이다 [S1].
- **결정적 시사점 — 공개 텍스트 vs 비공개/음성 분리**: Discord조차 **텍스트 채널과 일반 DM은 모더레이션·검색·스팸 차단을 위해 평문(전송/저장 암호화)으로 유지**하고 실시간 음성/영상에만 MLS를 적용했다 [S3, S4]. 공개 대화방이 핵심인 모아에 텍스트 E2EE를 전면 도입하면 **AI 요약·전문 검색·유해물 자동 차단·신규 참여자의 과거 대화 열람**이 모두 불가능해진다. 따라서 **공개 방은 운영 인프라 계층의 전송·저장 암호화(TLS + DB/스토리지 볼륨 AES-256 암호화 적용 목표)**, **1:1 비밀 DM 및 비공개 그룹은 Phase 3 선택형 MLS E2EE**라는 하이브리드 정책이 합리적이다.

#### 3) AI 통합 대화 기능: "챗봇"에서 "지식화·에이전트 인프라"로

- **Strict RAG 기반 캐치업 요약**: Slack AI 등 엔터프라이즈 AI 채팅은 외부 사전학습 지식 대신 워크스페이스 내 실제 메시지와 파일에서만 근거를 추출하고 원문 메시지 인용 링크를 함께 제공하는 엄격한 RAG 구조를 통해 일일 다이제스트·스레드 요약을 제공한다 [M4, A1, A2].
- **대화형 시맨틱 검색**: 단순 키워드 매칭을 넘어 자연어 질의("지난주 모임 장소 결론이 뭐였지?")에 대해 한국어 키워드(BM25/PGroonga) + 벡터(`pgvector`)를 **RRF(Reciprocal Rank Fusion)**로 결합해 출처와 함께 답하는 구조가 표준화되고 있다 [A1, D3].
- **에이전트 및 자동화**: 자연어 기반 워크플로 생성과 MCP(Model Context Protocol)를 통한 외부 도구(GitHub, Notion, 캘린더 등) 연동이 확산 중이다 [M4, A2].
- **거버넌스 필수 조건**: **① 사용자 데이터 LLM 비학습(Zero-Data Training) 보증**과 **② 권한 상속(Permission-Aware RAG — 사용자가 접근 권한이 없는 비공개 방의 메시지는 AI 요약·검색에서 원천 배제)**이 신뢰의 전제 조건이다 [A1, A3].

#### 4) PWA 및 오프라인 우선(Offline-First)

- 웹 표준 스택(**W3C [Service Worker API](https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API) + [Push API](https://developer.mozilla.org/en-US/docs/Web/API/Push_API) + [Notifications API](https://developer.mozilla.org/en-US/docs/Web/API/Notifications_API) + Web Push RFC 8030 + VAPID RFC 8292 + [Badging API](https://developer.mozilla.org/en-US/docs/Web/API/Badging_API)**)만으로 별도 앱 스토어 심사 없이 푸시 알림과 오프라인 읽기 캐시를 구현할 수 있다 [W1, W2, WD5, WD6, MDN4, MDN5].
- **오프라인 캐싱과 스토리지 관리**: `web.dev` Learn PWA 및 MDN PWA 가이드는 앱 셸(HTML/CSS/JS)에 대한 **Cache Storage API** 전략(Cache-First / Stale-While-Revalidate)과 대화 데이터용 **[IndexedDB API](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API)**의 분리를 권장한다 [WD5, MDN4, MDN6]. 다만 브라우저 스토리지 압박 시 오프라인 데이터가 축출(Eviction)될 수 있고 `StorageManager.persist()` 요청도 거부(`false`)될 수 있으므로, 캐시는 서버 DB에서 재구축 가능한 휘발성 계층으로 취급하고 아웃박스 실패 안내·재연결 재동기화를 함께 설계해야 한다 [WD7, MDN6].
- **iOS Safari의 버전별 웹 앱·Web Push 조건(2025–2026)**: macOS Safari는 일반 탭에서도 Web Push를 지원하지만, **iOS/iPadOS에서는 일반 Safari 탭의 Web Push를 지원하지 않고 홈 화면에 추가된 웹 앱 컨텍스트에서만 사용자 제스처 기반 권한 요청을 허용한다** [W2, W3]. 버전별 차이는 다음과 같다.
  - **iOS/iPadOS 16.4 ~ 18.x**: 유효한 [Web App Manifest](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Manifest)(`display: "standalone"` 또는 `"fullscreen"`)를 제공하고 사용자가 **'홈 화면에 추가(Add to Home Screen)'**로 설치해야 웹 앱으로 실행되며 Web Push가 활성화된다 [W2, W3].
  - **iOS/iPadOS 26.0+ (Safari 26.0)**: WebKit 정책이 개편되어 **Web App Manifest 유무와 관계없이 홈 화면에 추가된 모든 웹사이트가 기본적으로 웹 앱으로 열리며**(사용자가 추가 시 "Open as Web App" 토글을 끄면 일반 브라우저 북마크로 추가 가능), Manifest는 필수가 아닌 아이콘·앱 이름·초기 URL·표시 모드를 제어하는 점진적 향상 메타데이터로 동작한다 [W6]. 다만 일반 Safari 탭에서 Web Push를 받을 수 없어 홈 화면 추가 전환 마찰 자체는 여전히 남으므로, 모아는 구버전 iOS 호환성과 일관된 앱 경험(`display: "standalone"`, 아이콘, `share_target`)을 위해 유효한 Manifest를 지속 제공하고 [WD5, MDN4], Phase 2 Capacitor 앱으로 이 마찰을 근본 해소한다. WebKit이 도입한 **Declarative Web Push**는 Service Worker 기동 실패 시에도 OS 차원에서 알림을 안정적으로 표시해 배터리·신뢰성을 높여준다 [W4].

#### 5) 모바일 확장 전략 비교 (React 19 + Vite 8 기준)

| 접근 방식 | 코드 재사용(현행 Vite) | iOS 푸시 알림 | 스토어 배포 | 개발·유지보수 비용 | 모아(Moa) 적합도 |
| --- | --- | --- | --- | --- | --- |
| **PWA 단독** | 100% | 홈 화면 추가 필수(전환 이탈 높음) [W3] | 불가 | 매우 낮음 | **1단계 필수 (3~6개월)** |
| **Capacitor (Ionic)** | **~95% (Vite 빌드 그대로 래핑)** [W5] | **네이티브 APNs / FCM** (제약 없음) | App Store / Play Store | 낮음~중간 | **2단계 최우선 추천 (6~12개월)** |
| **Tauri Mobile** | ~90% (WebView + Rust) | 커뮤니티 플러그인/커스텀 의존(성숙도 낮음) | 가능 | 중간 | 데스크톱 우선 시 적합, 모바일 우선엔 비추천 |
| **React Native (Expo)** | 로직만 공유(UI 전면 재작성) | 네이티브 APNs / FCM (최상) | 가능 | 높음(2개 UI 코드베이스) | 초고성장 이후 네이티브 제스처 극대화 시점(12개월+)에만 검토 |

#### 6) 멀티미디어 및 실시간 음성/영상

- **이미지/파일 스토리지**: **Cloudflare R2**는 S3 호환 API를 제공하면서도 **이그레스(트래픽 전송) 비용이 0원**이므로 이미지·첨부파일 조회가 빈번한 커뮤니티 채팅에서 AWS S3 대비 운영비를 획기적으로 절감한다 [C1]. 클라이언트가 API로부터 단기 **Presigned PUT URL**을 받아 R2로 직접 업로드(API 서버 메모리·대역폭 병목 제거)하고, 조회는 JWT 검증 Cloudflare Worker 또는 단기 Presigned GET URL로 보호하는 패턴이 정석이다 [C1]. 전송 시에는 `web.dev` 이미지 최적화 가이드에 따라 **WebP/AVIF** 차세대 포맷 변환과 반응형 크기 제공으로 모바일 데이터 소모와 LCP 부담을 낮춘다 [WD2].
- **실시간 음성/영상**: 오픈소스 기반 **LiveKit WebRTC SFU**가 웹/모바일/AI 보이스 에이전트까지 아우르는 사실상 표준으로 자리 잡았다. 브라우저 표준 **[WebRTC API](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API)** 기반의 시그널링·ICE/TURN·SFU 토폴로지를 활용해 저지연 음성 허들을 구성하고 [WD8, MDN8], **LiveKit Egress**를 통해 음성/영상 세션을 MP4 또는 HLS 세그먼트로 Cloudflare R2에 직접 저장·스트리밍할 수 있다 [C2]. 향후 음성 E2EE 확장 시에도 **WebRTC Encoded Transforms**로 SFU를 거치면서도 종단 간 프레임 암호화를 결합할 수 있다 [MDN8].

#### 7) 알림·읽음 상태 및 피로도 관리

- 단순 실시간 수신을 넘어 **방별 `lastReadMessageId` 커서 기반 안 읽은 수(Unread Count)**, `@멘션`·답장 우선 알림, 방별 알림 등급(전체 / 멘션만 / 일일 AI 요약 / 음소거)과 방해 금지 시간 설정이 리텐션과 이탈 방지의 핵심이다.

#### 8) 모더레이션·신뢰안전(Trust & Safety) 및 국내 규제

- **다층 AI 모더레이션 스택**: 단순 금칙어 필터의 한계를 보완하기 위해 **OpenAI `omni-moderation-latest`**(텍스트+이미지 멀티모달 분류) [R1]와 **Meta Llama Guard**(오픈웨이트·커스텀 정책 택소노미 적용 가능) [R2], 그리고 한국어 비속어·혐오 표현 특화 경량 분류 모델(또는 Vertex AI/Gemini 안전 필터)을 조합해 실시간 스팸·욕설·유해 이미지를 자동 탐지·블라인드 처리한다. *(참고: 기존 독성 점수화 도구로 널리 쓰이던 **Google Perspective API**는 2026년 2월 신규 요청 마감 및 **2026년 12월 31일 공식 서비스 종료 예정**이므로 모아의 중장기 모더레이션 스택에서 제외한다 [R5].)*
- **국내 법·규제 환경(개정 정보통신망법 등)**:
  - 가족·지인 간 사적 대화방과 달리 **불특정 다수가 접근 가능한 '공개 오픈채팅방'**은 허위조작정보 및 불법유해정보 유통 시 플랫폼의 관리 의무·자율규제 체계(신고 접수, 임시조치, 운영 정책 고지, 감사 로그) 적용 논의 대상이 된다 [R3, R4].
  - 이외에도 **개인정보보호법(PIPA)**(최소 수집, 동의·파기, 접속 기록 보관), **청소년보호법** 등을 고려해 초기부터 **신고·차단·임시 숨김·관리자 감사 로그(AuditLog)**를 핵심 스키마에 내재화해야 한다.

---

## 3. 유사 제품 경쟁 분석 및 "모아(Moa)" 포지셔닝 전략

### 3.1 주요 경쟁 제품 비교 매트릭스

| 서비스 | 핵심 포지션 | 주요 강점 | 주요 약점 / 사용자 페인포인트 | 모아(Moa)에 주는 시사점 |
| --- | --- | --- | --- | --- |
| **Discord** | 글로벌 커뮤니티·음성 표준 [M1] | 무료 무제한 이력, 저지연 음성(MLS E2EE), 풍부한 봇 생태계 | 앱이 무겁고 UI·권한 구조가 복잡해 비개발자·일반인 진입 장벽이 높음; 비동기 검색·지식 정리에 취약 [M7] | 가볍고 직관적인 웹 UX와 체계적 대화 정리로 차별화 가능 |
| **Slack** | 엔터프라이즈 협업·AI 실행 계층 [M4] | SaaS 연동, 워크플로, Strict RAG 기반 Slack AI 요약/검색 [A1, A2] | 높은 시트당 요금, 무료 플랜 90일 이력 제한, 개방형 대중 커뮤니티에 부적합 [M7] | "Slack AI 수준의 요약·검색"을 개방형 커뮤니티에 합리적 비용으로 제공 |
| **Matrix / Element** | 탈중앙·연합·보안 표준 [M7] | 기본 E2EE, 서버 연합(Federation), 데이터 주권 [M7] | 암호화 키 백업·기기 검증 UX가 복잡하고 대형 방 초기 동기화가 느림 | 일반 공개 커뮤니티에는 과도한 E2EE 마찰을 피하고, 비공개 영역만 선택형 제공 |
| **Zulip** | 고밀도 비동기 기술 토론 [M8] | 채널 + 토픽 이중 스레딩으로 잡음 최소화, 오픈소스(Apache 2.0) [M8] | 캐주얼·실시간 커뮤니티 감성이 약하고 토픽 지정 학습 비용 존재 | 강제 토픽 대신 "경량 스레드 + AI 자동 주제 묶음/요약"으로 진입장벽 완화 |
| **ZEP (젭)** | 무설치 웹 공간형 메타버스 커뮤니티 [M9] | **URL 클릭 1회 무설치 진입(Zero Friction)**, 소그룹/근접 채팅, 교육·행사 특화 [M9, M10] | 2D 아바타 맵 오버헤드로 일상적 모바일 텍스트 소통·장기 아카이빙에는 무거움 | ZEP이 증명한 "무설치 링크 즉시 진입"을 초경량 텍스트·지식 커뮤니티로 이식 |
| **카카오톡 오픈채팅** | 국내 대중 비지인 오픈 커뮤니티 표준 [M5] | 국민 메신저 기반 압도적 유입·즉시성 [M5] | **극심한 대화 휘발성·검색 불가**, 스팸/도배/테러, 개인 메신저 피로감, 웹 검색·외부 공유 한계 [M5, M6] | 국내 사용자가 가장 크게 체감하는 페인포인트 — 모아의 직접 공략 지점 |
| **네이버 오픈톡 / 밴드** | 포털 미디어 연계(오픈톡) / 폐쇄형 모임 관리(밴드) [M5] | 오픈톡: 스포츠·뉴스 실시간 결합 / 밴드: 게시판·일정·앨범 아카이빙 [M5] | 오픈톡: 악플·일회성 소모 / 밴드: 폐쇄적·비지인 유입 및 실시간 호흡 둔화 [M5, M6] | "실시간 채팅의 호흡"과 "밴드·카페급 지식 보존"의 간극을 AI로 연결 |

### 3.2 시장 공백(White Space)과 포지셔닝 옵션 평가

국내외 경쟁 구도를 **진입 마찰도(설치·복잡성)**와 **정보 보존성(휘발 vs 지식 축적)** 두 축으로 배치하면 명확한 공백이 드러난다.

```mermaid
quadrantChart
    title "채팅·커뮤니티 서비스 포지셔닝 맵 (2026)"
    x-axis "높은 진입 마찰 (앱 설치·복잡한 설정)" --> "낮은 진입 마찰 (무설치 웹·즉시 참여)"
    y-axis "휘발성 실시간 대화 중심" --> "구조화·지식 축적 중심"
    quadrant-1 "모아(Moa) 목표 영역 (무설치 + 지식 축적)"
    quadrant-2 "고기능 워크스페이스·아카이브"
    quadrant-3 "무거운 실시간·음성 커뮤니티"
    quadrant-4 "가벼운 휘발성 오픈채팅"
    "카카오톡 오픈채팅": [0.72, 0.18]
    "네이버 오픈톡": [0.80, 0.14]
    "ZEP (젭)": [0.82, 0.35]
    "Discord": [0.28, 0.32]
    "Matrix / Element": [0.15, 0.48]
    "Slack": [0.35, 0.80]
    "Zulip": [0.25, 0.88]
    "네이버 밴드": [0.42, 0.72]
    "모아 (목표)": [0.85, 0.82]
```

모아가 선택할 수 있는 중장기 포지셔닝은 크게 세 가지 옵션으로 정리된다.

| 옵션 | 포지셔닝 콘셉트 | 핵심 가치 제안 | 장점 | 리스크 |
| --- | --- | --- | --- | --- |
| **옵션 A (추천)** | **초경량 AI 네이티브 웹 오픈 커뮤니티** ("모여서 나누고, 흩어지지 않게 모으는 공간") | 링크 1번으로 모바일 웹에서 즉시 참여(게스트 읽기 포함), 실시간 대화는 AI 요약·한국어 하이브리드 검색으로 자동 지식화, AI 모더레이션으로 스팸 차단 | 모아의 현재 강점(200KB 미만 초경량 웹, 공개 방 중심)을 100% 살리며 국내 오픈채팅의 최대 불만(휘발·스팸·카톡 피로)을 정면 해결 | 초기 빈 방(콜드스타트) 극복을 위해 명확한 초기 버티컬(스터디·개발·행사·창작자) 공략 필요 |
| **옵션 B (확장 결합)** | **웹사이트 임베드형 커뮤니티 위젯 / 화이트라벨 SaaS** | 강의 사이트·뉴스레터·미디어·SaaS·컨퍼런스 페이지에 경량 실시간 커뮤니티를 iframe/SDK로 임베드 | B2B2C 수익 모델 명확, 고객사가 트래픽을 직접 유입시켜 콜드스타트 완화 | 멀티 테넌시·SSO·커스터마이징 개발 부담으로 초기(3~6개월)에 착수하기엔 과함 |
| **옵션 C (비추천)** | **프라이버시 중심 E2EE 소규모 메신저** | Matrix보다 쉬운 MLS E2EE 비공개 채팅 | 보안 민감층 니즈 존재 | Signal/Telegram/WhatsApp/Matrix와 정면 충돌, 모아의 공개 방·웹 경량 자산과 방향 불일치 |

### 3.3 최종 포지셔닝 전략: "옵션 A 선점 → 옵션 B 수익화 확장"

1. **브랜드 서사("모아 / Moa") 정렬**: 사람만 모으는 것이 아니라 **흩어지는 대화 속 핵심 정보·링크·결론까지 자동으로 모아주는(Collect & Synthesize)** 커뮤니티로 정의한다.
2. **핵심 차별화 3기둥**:
   - **① Zero-Friction 웹 경험**: 초기 JS < 200KB, 모바일 Lighthouse 0.9+ 및 실사용자 INP ≤ 200ms 원칙을 사수한다 [WD1, WD3]. 공개 방은 로그인 없이 **게스트 읽기·SEO 색인**을 허용하고, 발언 시점에 카카오/구글/Passkey(WebAuthn) 1탭 인증으로 전환 마찰을 제거한다 [WD11, MDN11].
   - **② 대화가 지식으로 남는 AI 경험**: 방에 뒤늦게 들어와도 **"지난 24시간 30초 요약"**과 **"자연어 질문(원문 출처 링크 포함)"**으로 맥락을 즉시 파악한다.
   - **③ 개인 메신저와 분리된 클린 커뮤니티**: 카카오톡처럼 사생활 프로필이 노출되지 않으면서도, 방장 권한·슬로우 모드·AI 스팸/욕설 필터링으로 쾌적한 대화 품질을 유지한다.
3. **초기 집중 시장(Beachhead) → 확장 경로**:
   - **1차(3~12개월)**: IT/개발 스터디, 온라인 부트캠프·강의 Q&A, 컨퍼런스/해커톤 라이브 방, 뉴스레터·유튜버·인디 창작자 팬/독자 커뮤니티.
   - **2차(12개월+)**: 검증된 코어 엔진을 **임베드 위젯/SDK 및 전용 Space 플랜(옵션 B)**으로 패키징해 교육·행사·SaaS·미디어 고객에게 B2B2C 구독 제공.

---

## 4. 확장 시 고려해야 할 아키텍처 방향

현행 단일 노드 SQLite + 인메모리 세션 레지스트리 구조를 무중단·단계적으로 수평 확장 가능 구조로 전환하기 위한 목표 아키텍처는 아래와 같다.

```mermaid
flowchart TB
    subgraph Clients["클라이언트 계층"]
        Web["Web / PWA (React 19 + Vite 8, <200KB)"]
        Mob["Mobile App (Capacitor iOS/Android)"]
        Embed["Embed Widget / SDK (12m+)"]
    end

    subgraph Edge["엣지 & 게이트웨이"]
        CDN["CDN / WAF / L7 LB (Sticky Session, HTTP/3)"]
        R2["Cloudflare R2 + Media Worker (Presigned URL)"]
        LK["LiveKit WebRTC SFU (12m+)"]
    end

    subgraph Core["Stateless API & Realtime 클러스터 (Hono + Socket.IO 4.8)"]
        API1["Node 1 (HTTP + Socket.IO)"]
        API2["Node 2..N (HTTP + Socket.IO)"]
    end

    subgraph Bus["실시간 백본 & 비동기 큐"]
        Redis["Redis Cluster (Streams Adapter, Presence, Revocation, Rate Limit)"]
        Queue["BullMQ Workers (Push Fan-out, Media Thumb, AI Digest, Moderation)"]
    end

    subgraph Data["데이터 & 검색 계층"]
        PG["PostgreSQL + PgBouncer (Messages/MessageSendKey, 12m+ createdAt Partitioned, PGroonga, pgvector)"]
        Search["Meilisearch (선택: 초고속 오타교정 검색 확장 시)"]
    end

    subgraph Ext["외부 서비스"]
        Push["Web Push (VAPID) / FCM / APNs"]
        LLM["LLM / Embedding / Moderation API"]
    end

    Web & Mob & Embed --> CDN
    CDN --> API1 & API2
    Web & Mob -.->|"직접 업로드/조회"| R2
    Web & Mob -.->|"음성/영상 (12m+)"| LK

    API1 & API2 <-->|"Redis Streams (deliverLocal + Revocation Fencing, TLS/ACL)"| Redis
    API1 & API2 --> PG
    API1 & API2 --> Queue

    Queue --> PG
    Queue --> R2
    Queue --> Push
    Queue --> LLM
    PG -.->|"Outbox 비동기 동기화 (선택)"| Search
```

### 4.1 데이터베이스 진화: SQLite → PostgreSQL 중심 하이브리드

#### 1) 전환 경로 평가: SQLite 유지(WAL/Litestream, Turso) vs PostgreSQL

| 후보 | 장점 | 채팅 워크로드 한계 | 판정 |
| --- | --- | --- | --- |
| **SQLite + WAL + Litestream** | 운영 단순, S3/R2 연속 백업 가능 [D2] | 단일 노드 단일 쓰기 락(동시 메시지 폭주 시 `SQLITE_BUSY`), 수평 확장·복합 전문검색·벡터 미흡 | 로컬 개발·단일 인스턴스 프로토타입 전용 |
| **Turso (libSQL)** | `@prisma/adapter-libsql` 지원, 엣지 읽기 복제 우수 [D2] | 쓰기 집중(Write-heavy) 채팅 방에서 프라이머리 단일 쓰기 한계, 한국어 전문검색·고급 파티셔닝·확장 생태계 열위 | 읽기 위주 콘텐츠 앱엔 적합하나 채팅 메인 DB론 비추천 |
| **PostgreSQL 16/17** | 다중 동시 쓰기(MVCC), 테이블 파티셔닝, **`PGroonga` + `pgvector` 단일 DB 통합**, 생태계 성숙 [D1, D3] | 커넥션 풀 관리(PgBouncer) 필요 | **표준 채택 (Phase 1)** |
| **PostgreSQL + ScyllaDB (장기)** | Discord가 177노드 Cassandra → 72노드 ScyllaDB로 p99 읽기 15ms·쓰기 5ms 달성 [D1] | 운영 복잡도·비용이 매우 높아 일 수천만 건 이하에선 과설계 | **12개월+ 초대규모 옵션** (`MessageRepository` 추상화만 선행) |

#### 2) Prisma 7 기반 저비용 마이그레이션 및 스키마 설계

- **Prisma 7 이점**: 현재 모아는 이미 Prisma 7.10의 순수 TypeScript 클라이언트와 드라이버 어댑터(`@prisma/adapter-better-sqlite3`)를 사용 중이다 [D2]. `datasource`를 `postgresql`로 전환하고 `app/apps/api/src/lib/db.ts`의 어댑터를 **`@prisma/adapter-pg` + `pg.Pool`(+ PgBouncer Transaction Pooling)**로 교체하면 도메인 서비스 코드 대부분을 재사용할 수 있다 [D2].
- **ID·멱등성 및 파티셔닝 전략 (PR #1 canonical 계약 통일 및 안정 ID·FK 전환 절차)**:
  - **PR #1 canonical 멱등성·순번 계약 계승 (전 단계 단일 계약)**: PR #1(`docs/design-improvement.md` B1·B2)을 단일 기준(Canonical)으로 삼아 1단계부터 다음 계약을 Phase 1~3 전 구간에 일관 적용한다.
    - **멱등 키 테이블**: `Message` 본 테이블이 아니라 **처음부터 비파티션 별도 테이블 `MessageSendKey(senderId, clientId, messageId, createdAt)`**에 `PRIMARY KEY (senderId, clientId)`로 둔다. 메시지 `INSERT`와 동일 DB 트랜잭션에서 기록하고 **7일 유지** 후 정리한다(C6 정리 작업과 동일 주기). 클라이언트의 오프라인 아웃박스 재전송 보관 상한도 **7일**로 일치시켜(7일 초과 미전송 항목은 만료·사용자 확인 재전송 처리) 7일 내 재시도 시 중복 생성 0건을 보장한다.
    - **방 내 순번**: `Room.lastSeq Int` + `Message.seq Int`를 도입해 메시지 저장 트랜잭션에서 `Room.lastSeq`를 원자적으로 1 증가시켜 부여한다(기존 메시지는 방별 `(createdAt, id)` 순서로 백필). 비파티션 DB에서는 `@@unique([roomId, seq])`를 두고, 파티션 전환 시 PostgreSQL 규칙에 따라 `UNIQUE (roomId, seq, createdAt)`으로 변경하며 순번 유일성 보장은 `Room.lastSeq` 원자 증가가 맡는다.
  - **안정 ID 유지 원칙 (`cuid()` 불변, `TEXT` 타입 유지)**:
    - 현행 `Message.id`는 `cuid()` 문자열(`TEXT`)이며 외부 공유 링크, AI 요약 원문 인용, 클라이언트 캐시, `MessageSendKey.messageId`, `RoomMember.lastReadMessageId`, 자식 테이블 참조가 모두 이 ID에 의존한다. 기존 `cuid()` 값은 PostgreSQL `UUID` 컬럼에 그대로 적재할 수 없고, 과거 ID를 일괄 치환하려면 별도 `MessageIdMap(oldCuid PK, newUuid UNIQUE)` 매핑 테이블과 전 자식·외부 링크 이중 조회 계층이 필요해 위험과 비용이 과도하다.
    - 따라서 **기존 `Message.id` 컬럼 타입(`TEXT`)과 과거 `cuid()` 값은 절대 변환하지 않고 그대로 유지(안정 ID 유지안)**한다. 향후 신규 행의 인덱스 지역성 개선이 필요할 경우에만 신규 생성기를 `TEXT` 호환 시간 정렬 문자열(UUIDv7 문자열 또는 ULID)로 교체할 수 있으나, 파티션 키는 ID 문자열이 아니라 `createdAt`을 사용한다.
  - **파티셔닝과 PK·유니크·FK 공존 구조 ([PostgreSQL Table Partitioning](https://www.postgresql.org/docs/current/ddl-partitioning.html) [D6])**:
    - **Phase 1(PostgreSQL 전환 초기 — 파티셔닝 보류)**: 누적 수천만 행 미만 단계에서는 비파티션 단일 `Message` 테이블과 `(roomId, createdAt DESC, id DESC)`, `(roomId, seq)` 인덱스로 충분하다. `MessageSendKey`는 PR #1부터 이미 비파티션으로 분리되어 있으므로 Phase 1 전환 및 향후 Phase 3 파티셔닝 모두 스키마 재설계 없이 그대로 유지된다. 단, 추후 Phase 3 복합 FK 전환을 대비해 Phase 1~2에서 신규 추가하는 자식 테이블(`Attachment`, `Reaction`, `ModerationReport`)에는 `messageCreatedAt DateTime` 컬럼을 함께 저장해 둔다.
    - **Phase 3(대용량 시 `createdAt` 월별 Range 파티셔닝 전환)**:
      1. **PK·유니크**: `PARTITION BY RANGE (createdAt)` 적용 시 `PRIMARY KEY (id, createdAt)` 복합 PK와 `UNIQUE (roomId, seq, createdAt)`으로 구성한다 [D6]. 비파티션 `MessageSendKey`는 변경 없이 그대로 유지한다.
      2. **자식 테이블 FK 및 참조 정합성**: PostgreSQL에서 파티션 테이블을 참조하는 FK는 파티션 키를 포함한 `(id, createdAt)` 복합 참조가 필요하다 [D6]. 강한 참조가 필요한 `Attachment`·`Reaction`·`ModerationReport`는 복합 `FOREIGN KEY (messageId, messageCreatedAt) REFERENCES Message(id, createdAt)`로 재구축하고, 콜드 아카이브(R2 Parquet) 이관이 잦은 참조(`MessageSendKey.messageId`, `RoomMember.lastReadMessageId`, `Message.replyToId`/`threadRootId`)는 DB FK 대신 앱 트랜잭션 검증 + 고아 참조 점검 배치로 관리한다.
      3. **기존 ID·FK 무중단 전환, 검증 및 롤백 절차 (7단계)**: 단순 `ALTER TABLE RENAME` 스왑만으로는 기존 자식 테이블의 PostgreSQL FK(이전 테이블 OID 참조)가 새 파티션 테이블로 자동 이관되지 않으므로 아래 순서를 따른다.
         - **① 준비**: 월별 파티션이 사전 생성된 `Message_part` (`PRIMARY KEY (id, createdAt)`, `UNIQUE (roomId, seq, createdAt)`) 생성 및 자식 테이블의 누락 `messageCreatedAt` 백필(신규 행은 앱·트리거로 자동 기록).
         - **② 전환 중 동시 쓰기(Dual-Write)**: 기존 `Message`에 `AFTER INSERT/UPDATE/DELETE` 트리거(또는 `MessageRepository` 이중 쓰기)를 부착해 전환 중 발생하는 모든 동시 쓰기를 `Message_part`에 멱등 반영(`ON CONFLICT (id, createdAt) DO UPDATE`).
         - **③ 과거 이력 청크 백필**: 컷오버 기준 시점 이전 과거 행을 `(createdAt, id)` 키셋 청크(예: 1만 건 단위, 쓰기 스로틀링)로 기존 `cuid()` 그대로 `Message_part`에 백필.
         - **④ 정합성 검증**: 월별 행 수, `MAX(seq)`/`SUM(seq)` 체크섬, 샘플 행 컬럼 해시, `MessageSendKey`·자식 테이블 고아 참조 0건 대조.
         - **⑤ FK 재구축 포함 컷오버**: 짧은 쓰기 동결 창(수 초 내 `LOCK TABLE Message IN ACCESS EXCLUSIVE MODE` 또는 읽기 전용 전환)에서 잔여 델타 일치 확인 → (a) 기존 `Message`를 가리키는 자식 FK 명시적 `DROP CONSTRAINT` → (b) 테이블 스왑(`Message` → `Message_legacy`, `Message_part` → `Message`) 및 인덱스·제약명 정비 → (c) 자식 테이블에 신규 `Message(id, createdAt)` 대상 복합 FK를 `NOT VALID`로 추가 후 쓰기 잠금 즉시 해제 → (d) 서비스 재개 뒤 무잠금 온라인 `VALIDATE CONSTRAINT` 실행.
         - **⑥ 롤백 안전망(24~72시간 역방향 이중 쓰기)**: 컷오버 직후 신규 `Message` → `Message_legacy` 역방향 트리거를 24~72시간 유지한다. 파티션 프루닝 누락·쿼리 플랜 회귀 등 이상 발생 시 데이터 유실 없이 `Message_legacy`로 즉시 역스왑하고 기존 단일 FK를 복원(롤백)할 수 있다.
         - **⑦ 정리**: 안정화 확인 후 역방향 트리거 제거, `Message_legacy` 아카이브 후 삭제. 파티션 키 누락 풀스캔 모니터링 [D1] 및 오래된 파티션 R2 Parquet 콜드 아카이빙 병행.
- **한국어 전문 검색 & AI RAG 검색**:
  - **1단계(Phase 2 초기 — 단일 DB Zero-ETL)**: PostgreSQL에 **`PGroonga`**(별도 동기화 파이프라인 없이 한국어 띄어쓰기·부분일치·형태소 검색 지원)와 **`pgvector`**(HNSW 인덱스, `halfvec` 반정밀도 양자화로 메모리 절감)를 함께 올려 **키워드 + 벡터 RRF 하이브리드 검색**을 구현한다 [D3, D4].
  - **2단계(검색 UX 고도화 시)**: 오타 교정(Typo-tolerance), 실시간 자동완성, 다중 패싯 필터가 핵심 차별점이 되는 시점에 **Meilisearch**를 Transactional Outbox + Redis Streams 비동기 동기화로 추가한다 [D5].
- **단계적 스키마 확장 항목**:
  - `Room`: `slug`, `description`, `category`, `visibility (PUBLIC | UNLISTED | PRIVATE)`, `spaceId`, `slowModeSec`, `archivedAt`.
  - `RoomMember`: `role (OWNER | ADMIN | MODERATOR | MEMBER)`, `lastReadMessageId`, `notificationLevel (ALL | MENTIONS | DIGEST | NONE)`, `mutedUntil`.
  - `Message`: `type (TEXT | SYSTEM | MEDIA | SUMMARY)`, `threadRootId`, `replyToId`, `editedAt`, `deletedAt`, `moderationStatus`.
  - 신규 모델: `Attachment`, `Reaction`, `PushSubscription`, `ModerationReport`, `AuditLog`, `RoomSummaryDigest`, `UserPreference(locale, timezone, theme)`.

### 4.2 실시간 소켓 및 수평 확장 (Socket.IO + Redis Streams)

현행 [`app/apps/api/src/ws/socket.ts`](../app/apps/api/src/ws/socket.ts)와 [`app/apps/api/src/lib/session.ts`](../app/apps/api/src/lib/session.ts)에서 확인된 확장 병목을 다음 4가지 설계로 해소한다.

1. **인터노드 어댑터: `@socket.io/redis-streams-adapter` 채택 및 종단 간 전달 보장 범위**
   - 일반 `@socket.io/redis-adapter`(Classic Pub/Sub)는 Redis 연결 순단 시 브로드캐스트 패킷을 복구할 수 없다 [T1]. 반면 **`@socket.io/redis-streams-adapter`**는 Redis Streams(`XADD`/`XREAD`, `maxLen` 트리밍, 클러스터 `streamCount` 샤딩)를 통해 Redis 서버와의 일시 단절 시 스트림을 재개하고, 다중 노드 환경에서도 Socket.IO의 **`connectionStateRecovery`**를 지원한다 [T1, T2, T8]. 또한 어댑터는 Redis 페이로드를 서명·암호화·인증하지 않으므로 [T1], Redis 구간에 TLS·ACL·사설망 격리를 필수로 적용한다.
   - **단독 복구의 한계와 마지막 메시지 유실 시나리오**: Redis Streams와 `connectionStateRecovery`는 `maxLen` 트리밍, `maxDisconnectionDuration` 초과, 서버 강제 종료(`io server disconnect`), 오프셋 미초기화 또는 Redis 장애 시 복구가 실패할 수 있어 단독으로는 종단 간 무손실을 보장하지 않는다 [T1, T8]. 더 나아가 **수신자의 연결과 탭(`visible`)이 유지된 상태에서 방의 마지막 메시지가 DB 저장 후 `emit`만 실패하고 발신자도 재전송하지 않으면**, 후속 메시지가 없어 `seq` 공백이 드러나지 않고 재연결/`visibilitychange` 신호도 발생하지 않아 단순 재연결·공백 탐지만으로는 해당 메시지가 무기한 누락될 수 있다.
   - **종단 간 복구 계약 및 보장 범위 (PR #1 B1·B2 canonical 계약 통일)**:
     - **서버 측 내구성 발행 (`MessageOutbox`)**: 다중 노드 확장 시 `message:send` DB 트랜잭션에서 `Message` 저장·`Room.lastSeq` 증가·`MessageSendKey` 삽입과 함께 **동일 트랜잭션에 `MessageOutbox(roomId, seq, messageId, status='PENDING')`**를 기록한다. 커밋 직후 즉시 발행(`PUBLISHED`)하되, `emit`/Redis 발행 실패·노드 크래시 시 Outbox 워커가 백오프 재시도로 재발행해 발신자 재전송이나 후속 메시지 없이도 연결 중인 수신자에게 전달한다(클라이언트는 `id`/`seq` 중복 제거로 멱등 처리).
     - **수신 측 `afterSeq` 증분 동기화 및 후속 이벤트 무의존 복구**:
       1. 재연결 시 서버가 방 가입 완료 후 `session:ready { rooms: [{ roomId, lastSeq }] }`를 보내고, 클라이언트는 버퍼링 개시 뒤 **`GET /api/rooms/:id/messages?afterSeq=<seq>&limit=100`**(PR #1 B1·B2 canonical API)으로 빈 구간을 보충한다.
       2. 후속 메시지 도착 시 `seq > lastSeq + 1` 공백을 즉시 감지해 `afterSeq` 조회로 복구한다.
       3. **후속 메시지·재연결이 없는 마지막 메시지 유실 대비**: 활성(`visible`) 방에서 유휴 상태가 지속될 때 **주기적 고수위(`lastSeq`) 비교**(예: 15~30초 간격 경량 `room:sync-head` 하트비트 응답에 현재 활성 방의 서버 `Room.lastSeq`를 포함하거나 경량 `afterSeq` 확인)를 수행해 `serverLastSeq > clientLastSeq` 감지 시 즉시 `afterSeq` 조회로 누락된 마지막 메시지를 자동 보충한다.
     - **대형 공백 복구 기준 및 보장 범위 한정 (PR #1 B2 정의 일치)**: 공백 0~100건은 `afterSeq` 1회, 101~500건은 최대 5회로 전량 채우며, **501건 이상은 서버 고수위 `lastSeq` 기준 최신 500건만 채우고 이전 구간 앞에 경계를 표시**한다(나머지는 경계 스크롤 시 역방향 커서로 복원). 본 보고서에서 **"누락 0건"**은 **경계 표시 없이 빠진 메시지가 0건**이며, 마지막 메시지 `emit` 실패처럼 후속 이벤트가 없는 장애도 `MessageOutbox` 재발행 및 주기적 고수위(`lastSeq`) 비교를 통해 **유한 시간(Outbox 재시도 수 초 / 유휴 고수위 비교 ≤ 30초) 내 최종 복구**되는 범위로 명확히 한정한다.
2. **세션 폐기 전파 및 로컬 송신 게이트 리팩터링 (정상 지연·검증–`emit` 경합 차단, 비용 정정)**
   - **현행 비용의 정확한 진단**: `socket.ts:252-285`의 `handleSend`는 매 메시지마다 ① `io.in("conversation:<roomId>").fetchSockets()`로 방 전체 소켓 객체를 수집하고, ② `prisma.session.findMany({ where: { id: { in: sessionIds } } })`로 **수신자별 $N$회가 아닌 `IN` 일괄 DB 조회 1회**를 실행한 뒤, ③ `isFamilyRevoked` 검사 후 소켓마다 개별 `target.emit()`을 호출한다. 따라서 현행 단일 노드에서의 $O(N)$ 병목은 $N$건 후보·`IN` 파라미터/결과 처리, 개별 `emit` 반복(Socket.IO 방 단위 패킷 1회 인코딩 미활용), 그리고 $N$개 소켓으로의 네트워크 팬아웃이다. **`fetchSockets()`의 클러스터 전체 소켓 조회 RPC 팬아웃은 현행 단일 노드에는 없으며 다중 노드로 수평 확장한 후 발생하는 위험**이다.
   - **문제 인식 — Outbox 지연 창과 검증–`emit` 경합**: DB 폐기 커밋 후 Outbox 릴레이가 Redis에 쓰기 전에 지연·중단되면 Redis 연결 자체가 정상이어도 다른 노드의 로컬 맵·`MGET`은 모두 미폐기로 관측되어 비공개 방 메시지가 유출될 수 있으며, 비동기 검증 응답 이후 실제 `emit` 직전에 폐기가 커밋되는 TOCTOU 경합도 차단해야 한다. 또한 원격 노드에 `io.to(room).emit()`을 그대로 날리면 Socket.IO 어댑터가 앱 검증을 거치지 않고 소켓에 즉시 써버린다.
   - **권위 있는 폐기 직렬화·펜싱 프로토콜 — PostgreSQL 단일 권위 배송 리스(`NodeDeliveryLease`) + 폐기 ACK 배리어 (멤버 전용·비공개 방 및 F01 동등 경계 유지)**:
     - **리스 권위와 폐기 권위의 단일화(비대칭 Redis 분단 차단)**: 배송 리스 권위를 Redis에 두면 A 노드만 Redis 선행 펜싱·`revocation:fence` 발행에 실패하고 DB에만 폐기를 커밋했을 때, Redis·릴레이 heartbeat에 정상 연결된 B 노드가 300ms마다 리스를 계속 연장하며 구 상태로 비공개 메시지를 송신하는 스플릿 브레인이 발생한다. 이를 원천 차단하기 위해 **폐기 상태(`Session.revokedAt`, 단조 증가 `RevocationState.revocationEpoch`)와 노드 배송 리스(`NodeDeliveryLease(nodeId PK, leaseExpiresAt, ackedEpoch)`)의 단일 권위 원천을 모두 PostgreSQL로 통합**한다(리스 갱신은 사용자·메시지 수가 아닌 API 노드 수에만 비례하므로 10~20노드 기준 초당 수십 건의 1행 PK 갱신으로 DB 부담이 극소).
     - **원자적 리스 갱신 차단 규칙**: 각 API 노드는 300ms 주기로 자신이 로컬 반영 완료한 `localSyncedEpoch`를 제시해 PostgreSQL에서 1초 서버 TTL 리스를 갱신한다. 갱신 SQL은 **`WHERE nodeId = $nodeId AND $localSyncedEpoch >= (SELECT revocationEpoch FROM RevocationState WHERE id = 1)`** 조건을 원자적으로 강제한다.
       - 갱신이 0행(거부)을 반환하면 B 노드는 리스를 연장받지 못하며, 즉시 PostgreSQL에서 `epoch > localSyncedEpoch`인 미반영 폐기 레코드(`RevocationOutbox`)를 직접 읽어 자기 로컬 `revokedFamilies`·`socketsJoin("revoked")`·`disconnectSockets(true)`에 동기 반영(`localSyncedEpoch` 전진)한 뒤에만 새 리스를 재획득할 수 있다.
       - 클럭 스큐·벽시계 점프(NTP 역행)를 방어하기 위해 각 노드는 갱신 성공 시 남은 유효 시간을 **단조 시계(`performance.now()`) 기반 `localLeaseMonotonicDeadline`**(서버 TTL 1,000ms 대비 안전 마진 차감 800ms 상한)으로 관리한다.
     - **권위 폐기 결정 경계(Linearization Point, $T_{\text{revoke}}$)**: A 노드가 아래 Step 1~2(PostgreSQL `Session.revokedAt` + `revocationEpoch = E+1` 커밋 후, 커밋 시점 활성 리스 보유 노드 전원의 `ackedEpoch >= E+1` 확인 또는 미응답 노드의 `maxActiveLeaseExpiresAt + clockSkewGuard` 만료 대기)를 완료한 시점을 $T_{\text{revoke}}$로 정의한다. $T_{\text{revoke}}$ 이후에는 A만 Redis에 실패하고 Outbox 릴레이가 지연된 비대칭 장애에서도 어떤 노드가 리스를 연장해 구 상태로 송신하는 것이 구조적으로 불가능하다.
     - **폐기 절차 (A 노드 — DB 단일 권위 커밋 + 빠른 경로 Redis 배리어 + 유한 시간 수렴)**:
       1. **Step 1 (로컬 즉시 차단 + DB 단일 권위 원자 커밋)**: A 노드는 먼저 로컬 `markFamilyRevoked(familyId)` + `socketsJoin("revoked")`를 동기 실행한 뒤, **단일 PostgreSQL 트랜잭션**에서 ① `Session.revokedAt = NOW()` 갱신, ② `RevocationState.revocationEpoch` 1 증가(`E → E+1`), ③ `RevocationOutbox(familyId, epoch=E+1, status='PENDING')` 삽입, ④ 현시점 활성 노드(`leaseExpiresAt > NOW() AND ackedEpoch < E+1`)의 목록과 최대 만료 시각 `maxActiveLeaseExpiresAt` 스냅샷 조회를 원자적으로 커밋한다. 이 커밋 시점부터 `E+1`을 미반영한 어떤 노드(B 포함)도 PostgreSQL 리스를 더 이상 연장할 수 없다.
       2. **Step 2 (빠른 경로 Redis 펜싱 전파 + 유한 배리어 수렴)**: DB 커밋 직후(빠른 경로) A 노드는 Redis `SET revoked:committed:<familyId> <E+1> EX 900` 및 `revocation:fence { familyId, epoch: E+1 }`를 발행한다. 정상 Redis 경로에서는 각 활성 노드가 수신 즉시 로컬 `revokedFamilies` 반영·`socketsJoin("revoked")`·`disconnectSockets(true)`를 동기 실행하고 `localSyncedEpoch = E+1`로 전진시킨 뒤 `NodeDeliveryLease.ackedEpoch = E+1` 및 A 노드로 `ACK`를 반환해 수 ms 내 $T_{\text{revoke}}$가 확정된다. 반대로 **A 노드만 Redis 기록·발행에 실패하고 Outbox 릴레이도 지연된 경우**, B 노드의 다음 300ms 리스 갱신이 PostgreSQL에서 즉시 거부되어 ① B가 DB에서 `E+1`을 직접 동기 반영해 `ackedEpoch >= E+1`로 갱신하거나, ② DB 접근 불가·정지 상태인 B의 단조 시계 리스(800ms)가 반드시 만료된다. 따라서 A 노드는 **`allActiveNodesAcked(E+1)` OR `now >= maxActiveLeaseExpiresAt + 200ms(스큐 마진)`** 중 먼저 도달하는 시점(최대 ~1.2초 유한 상한, 무기한 대기 없음)에 $T_{\text{revoke}}$를 확정한다.
       3. **Step 3 (Outbox 정리 및 롤백 안전성)**: Outbox 릴레이 워커가 Redis 키 반영을 확인하면 `RevocationOutbox`를 `PUBLISHED`로 갱신한다. Step 1 DB 트랜잭션 자체가 실패·롤백된 경우에는 `revocationEpoch`가 오르지 않으며 A 노드의 로컬 `pending` 마크만 현행 `session.ts` 소유권 규칙(`unmark-ownership`)대로 안전 해제한다.
     - **폐기 완료 확정 불가 시 응답 및 송신 차단 정책**:
       - **PostgreSQL 커밋 자체 실패(DB 장애)**: 폐기가 권위 저장소에 기록되지 않았으므로 로그아웃 요청에 성공(`204`)을 반환하지 않고 **`503 SERVICE_UNAVAILABLE`**(토큰 재사용 경로는 `503` + 로컬 세션 즉시 차단 및 경보)을 반환한다. 동시에 PostgreSQL 장애로 클러스터 전체 노드가 리스를 갱신할 수 없으므로 최대 800ms 내 **전 노드의 비공개 방 로컬 송신이 자동 중단(fail-closed)**된다.
       - **DB 커밋 성공 후 배리어 확인용 재조회/Redis가 모두 실패한 경우**: 이미 `revocationEpoch = E+1`이 DB에 커밋되어 미반영 노드의 리스 연장이 차단되었으므로, A 노드는 최소 `leaseTTL(1,000ms) + clockSkewGuard(200ms)`(1.2초) 동안 대기해 기존 리스 만료를 보장한 뒤 응답을 반환(감사 로그·경보 기록)한다. A 노드 프로세스가 대기 중 강제 종료되어 응답하지 못하더라도 DB의 `E+1` 커밋 덕분에 1.2초 경과 후 전 노드가 안전 상태로 수렴한다.
     - **각 노드의 실제 로컬 송신 경로 적용 (`deliverLocal()` 로컬 송신 게이트)**:
       - 멤버 전용·비공개 방에서는 발신 처리 노드가 `io.to("conversation:<roomId>").emit()`으로 어댑터 직통 브로드캐스트를 수행하지 않고, **Redis Streams 인터노드 메시지 채널(또는 전용 `serverSideEmit`/어댑터 수신 훅)**로 `{ roomId, seq, message, minRevocationEpoch }`를 전 노드에 전달한다.
       - **각 API 노드는 자기 프로세스의 로컬 송신 핸들러 `deliverLocal(roomId, payload)`에서 로컬 소켓 집합(`io.of("/").adapter.rooms.get("conversation:<roomId>")`)에 대해서만 아래 2단계 펜싱 후 송신**한다.
       - **1단계 (권위 상태·에포크 동기화 확인, `await`)**: 로컬 방 소켓 중 PR #1 E1의 동기 제외 방(`pending`, `revoked`, 현재 시각 기준 지난 `exp:<버킷>`)에 속하지 않은 활성 후보와 고유 `familyId` 집합을 뽑는다. ① `localSyncedEpoch < payload.minRevocationEpoch`이거나 리스 갱신 거부/만료·Redis 장애·`revocation:relay_heartbeat` 만료가 감지된 경우, Redis 캐시를 신뢰하지 않고 **즉시 PostgreSQL `RevocationOutbox` 증분 동기화 및 `NodeDeliveryLease` 재획득**을 시도한다(DB까지 장애로 리스를 획득·유지할 수 없으면 **비공개 방 로컬 송신을 즉시 보류(순수 fail-closed)**하며, 클라이언트는 복구 후 `MessageOutbox`·`afterSeq`로 메시지를 회수한다). ② 정상 리스 보유 중에는 Redis 파이프라인 1회로 후보 `familyId`의 `revoked:committed:<id>` 존재 여부를 확인한다.
       - **2단계 (검증–`emit` TOCTOU 차단 — `await` 없는 단일 동기 구간)**: 1단계 비동기 확인 직후 실제 송신 직전에 **`await` 없는 단일 동기 구간**에서 다음 세 가지를 한 번에 검사한다. ① **`performance.now() < localLeaseMonotonicDeadline`**(PostgreSQL 승인 배송 리스 유효 — 리스 갱신이 차단되었거나 정지·분단된 노드의 지연 송신을 구조적으로 차단; 만료 시 즉시 송신 중단·fail-closed), ② 로컬 `revokedFamilies` 맵 및 동기 제외 방(`pending`, `revoked`, 현재 시각 기준 지난 `exp:<버킷>` — `revocation:fence` 또는 DB 증분 동기화 완료 시 동기 갱신되므로 지연 코루틴도 즉시 차단), ③ `localSyncedEpoch >= payload.minRevocationEpoch`. 통과한 로컬 소켓에만 `socket.emit("message:new", result)`을 실행하고, 탈락 소켓은 즉시 `socketsJoin("revoked")` + `disconnect(true)`한다.
     - **완전 공개 방 예외 허용 범위(명시적 구분)**: 비로그인 게스트 프리뷰로 누구나 열람 가능한 완전 공개 방에 한해서만 보안·제품 합의 하에 `deliverLocal()` 원격 검증 대신 `io.to("conversation:<roomId>").except(["pending", "revoked", ...지난 만료 버킷]).emit("message:new", result)` 직접 방 브로드캐스트(수 ms 비동기 전파 지연 허용)를 선택 적용할 수 있다. 이때 **`O(1)`은 서버의 브로드캐스트 API 호출 및 방 단위 패킷 인코딩 횟수이지, 실제 수신자 $N$명에게 프레임을 전달하는 전체 네트워크·소켓 I/O 팬아웃 비용($O(N)$)이 아니다.** 발신자 `message:send` 경로는 방 공개 여부와 무관하게 DB 트랜잭션 내 세션 검증을 유지한다.
     - **장애 복구 재동기화**: Redis 재연결, 리스 재획득 또는 릴레이 복구 시 각 노드는 새 리스를 활성화하기 **전에** `RevocationOutbox`의 최근 15분(`epoch > localSyncedEpoch`) 분량을 PostgreSQL에서 증분 재동기화해 누락된 폐기 패밀리를 일괄 `socketsJoin("revoked")` + `disconnectSockets(true)`한다.
   - **필수 검증 테스트 (Phase 1 완료 게이트)**:
     - ① **비대칭 Redis 분단 + 정상 B 리스 갱신 + Outbox 릴레이 지연 복합 장애 주입 테스트**: A 노드만 Redis 기록·`revocation:fence` 발행이 실패하도록 차단하고 Outbox 릴레이도 지연시킨 상태에서, Redis·릴레이 heartbeat에 정상 연결된 B 노드가 300ms마다 리스 갱신을 계속 시도하며 비공개 방 메시지를 송신하도록 주입한다. A 노드의 DB 폐기 커밋(`revocationEpoch = E+1`) 직후 B 노드의 PostgreSQL `NodeDeliveryLease` 갱신이 원자적으로 거부되어 (a) B가 DB에서 `E+1`을 직접 동기 반영해 즉시 차단하거나 (b) DB까지 지연 시 단조 시계 리스(800ms) 만료로 fail-closed 송신 중단됨을 확인하고, $T_{\text{revoke}}$(최대 1.2초 유한 수렴) 이후 폐기 세션 수신 0건 및 무기한 배리어 정지 0건 검증.
     - ② **검증 완료 직후–`emit` 직전 폐기 커밋 경합 테스트**: B 노드의 `deliverLocal()` 1단계 비동기 확인 완료 직후·2단계 동기 `emit` 직전에 인위적 지연(단기 지연 및 리스 TTL 초과 정지 2종)을 주입하고 그 틈에 A 노드에서 폐기를 완료($T_{\text{revoke}}$)하는 경합을 무작위 순서로 1,000회 반복 실행해, 동기 `revokedFamilies` 차단 및 단조 시계 배송 리스 만료 fail-closed로 $T_{\text{revoke}}$ 이후 폐기 세션 수신 0건 검증.
     - ③ **마지막 메시지 `emit` 실패·무후속·무재전송·연결 유지 테스트**: 발신자 `message:send`의 DB 저장 성공 직후 서버 `emit`만 강제 실패시키고 발신자 재전송·후속 메시지·수신자 재연결이 모두 없는 상태에서, `MessageOutbox` 재발행 및 활성 탭 주기적 `lastSeq` 고수위 비교로 수신자 화면에 마지막 메시지가 유한 시간(≤ 30초) 내 정확히 1회 복원됨을 검증.
     - ④ **PostgreSQL·Redis 장애 & 동시성 테스트**: PostgreSQL 장애 시 폐기 요청 `503` 반환 및 전 노드 리스 만료(≤ 800ms)에 따른 비공개 방 송신 자동 차단 검증, DB 커밋 성공 + Redis 완전 단절 시 1.2초 유한 수렴 및 복구 후 증분 재동기화 검증, 다중 노드 `mark-overwrite`·`unmark-ownership` 동시성 검증.
     - ⑤ **롤링 배포·스트림 트리밍 실패·대형 공백 테스트**: 다중 API 노드 롤링 배포 및 Redis Streams `maxLen` 트리밍 초과/`socket.recovered === false` 강제 유도 후 PR #1 B2 표 기준(공백 100·250·600건) `afterSeq` 재동기화로 경계 표시 없는 누락 0건 복원 검증.
3. **구독(Room Join) 스케일링 및 분산 Rate Limiting**
   - 사용자가 수백 개 방에 참여할 경우 `setupConnection`에서 모든 방을 순차 join하는 대신, **현재 열람 중인 활성 방(1~N개)만 `conversation:<roomId>`에 구독**하고, 나머지 방의 배지·미리보기 갱신은 개인 채널 `user:<userId>`로 경량 요약 이벤트만 푸시한다.
   - `hono-rate-limiter`와 Socket.IO 이벤트 제한을 **Redis Sliding Window** 저장소로 통합해 전 노드가 동일한 한도를 공유한다.
4. **로드밸런싱 & WebTransport**
   - HTTP Long-Polling 폴백 호환을 위해 L7 로드밸런서에서 쿠키/헤더 기반 Sticky Session을 설정하거나, 인증 후 WebSocket/WebTransport 직접 업그레이드 경로를 사용한다.
   - Phase 2~3에서 Socket.IO 4.8+의 **WebTransport(HTTP/3)**를 선택적으로 활성화해 모바일·불안정 망 지연을 개선하되, 브라우저 지원 편차 및 UDP 차단 환경을 위해 표준 WebSocket 자동 폴백을 유지한다 [T3, T4, MDN3].

### 4.3 푸시 알림 및 비동기 팬아웃 아키텍처

- **전송 경로 분리**: 메시지 DB 저장과 Socket.IO emit은 즉각 완료하고, 알림 처리는 **BullMQ(Redis 기반)** 비동기 워커로 위임해 채팅 응답 지연을 0에 가깝게 유지한다.
- **Presence 인지 스마트 라우팅**:
  1. 워커가 Redis Presence(`active_room:<userId>`)를 조회해 해당 방을 현재 포그라운드에서 보고 있는 사용자는 푸시에서 제외.
  2. 나머지 멤버의 `notificationLevel` 평가(`ALL`, `@멘션`/`답장` 일치 시 `MENTIONS`, `NONE` 제외).
  3. 대형 공개 방(예: 500명+)에서 단시간 메시지 폭주 시 사용자별 **Coalescing Window(예: 10~30초 묶음)**로 "OO방에 새 메시지 14건" 형태로 압축해 푸시 스톰과 사용자 이탈 방지.
- **멀티 채널 전송 어댑터**:
  - **Web Push**: 표준 **RFC 8030 + VAPID(RFC 8292)** 기반의 [Web Push Protocol](https://web.dev/articles/push-notifications-web-push-protocol) 및 브라우저 Service Worker의 [Push API / Notifications API / Badging API](https://developer.mozilla.org/en-US/docs/Web/API/Push_API) 연동 [W1, WD6, MDN5] + Apple WebKit의 **Declarative Web Push** 페이로드 포맷 호환 [W4]. 구독 만료(`404`/`410 Gone`) 응답 시 `PushSubscription` 레코드를 자동 정리한다 [WD6].
  - **모바일 네이티브(Phase 2 Capacitor)**: 동일 워커 인터페이스 뒤에 **FCM HTTP v1(Android)** 및 **APNs(iOS)** 어댑터를 추가.

### 4.4 미디어 파이프라인 및 실시간 음성/영상

- **미디어 업로드 흐름**: `POST /api/uploads/presign` (권한·용량·MIME 사전 검증) → 클라이언트에서 **Cloudflare R2 Presigned PUT URL** 직접 업로드 [C1] → 완료 통지 → BullMQ 미디어 워커가 **매직바이트 검증, EXIF/위치 메타데이터 스트리핑, Sharp(libvips) [WebP/AVIF](https://web.dev/articles/choose-the-right-image-format) 썸네일 생성 [WD2], OpenAI `omni-moderation` 이미지 안전 검사** [R1] 완료 후 첨부 레코드 활성화.
- **링크 프리뷰(OpenGraph)**: SSRF 방어(사설 IP 대역 차단, DNS 재바인딩 방지, 타임아웃·바이트 제한)가 적용된 격리 워커에서 메타데이터를 비동기 추출해 캐싱.
- **음성/영상(Phase 3)**: 코어 API는 참여 권한 검증 후 **LiveKit** 액세스 토큰만 발급하고, 실제 미디어 스트림은 표준 [WebRTC API](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API) 기반의 LiveKit SFU로 분리한다 [WD8, MDN8]. 필요 시 LiveKit Egress로 R2에 녹음본을 저장해 AI 회의 요약 파이프라인과 연결하며 [C2], 음성 E2EE가 요구되는 비공개 허들은 [WebRTC Encoded Transforms](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Using_Encoded_Transforms)(`RTCRtpScriptTransform`)로 워커 기반 프레임 암호화를 결합한다 [MDN8].

### 4.5 다국어(i18n) 및 현지화(l10n) 아키텍처

모아의 핵심 정체성인 **초기 JS gzip 200KB 미만**을 지키면서 글로벌 확장을 준비해야 한다.

- **프론트엔드 i18n 라이브러리 선정**:
  - `react-i18next`는 생태계가 크지만 코어 런타임(~6KB) + ICU 플러그인 + JSON 사전 로딩 오버헤드가 존재한다 [I1, I2].
  - **추천 1안: `Paraglide-JS`(inlang)** — Vite 빌드 타임에 번역 키를 일반 JS 함수(`m.room_join()`)로 컴파일해 **미사용 문자열·로케일을 완벽히 Tree-shaking**하고 런타임 오버헤드가 사실상 0이며, 타입 안전성과 ICU 포맷을 지원한다 [I1, I3].
  - **추천 2안: `Lingui`** — ~2KB 초경량 런타임과 네이티브 ICU MessageFormat·인라인 매크로 DX를 제공한다 [I2].
- **백엔드 에러·알림 다국어화**:
  - 현행 `app/apps/api/src/lib/errors.ts`와 `socket.ts`의 한국어 문자열 하드코딩을 점진적으로 해소한다. REST/Socket 에러는 안정적인 **`error.code` + 구조화 파라미터**(`{ min: 1, max: 4000 }`)를 반환해 클라이언트가 현재 로케일로 렌더링하고, 서버가 직접 생성하는 푸시 알림·이메일·시스템 메시지만 `UserPreference.locale`과 `Accept-Language` 헤더로 서버 템플릿 렌더링한다.
- **로케일·CJK/RTL 및 실시간 AI 번역**:
  - 날짜·상대시각·숫자는 외부 대형 라이브러리 대신 브라우저/Node 표준 **[`Intl.DateTimeFormat`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/DateTimeFormat), [`Intl.RelativeTimeFormat`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/RelativeTimeFormat)**을 사용하고, 한국어·일본어·이모지 결합 문자(ZWJ)의 정확한 글자 수 카운트·검색 하이라이트·단어 분할에는 **[`Intl.Segmenter`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/Segmenter)**를 활용해 외부 토크나이저 번들 추가를 방지한다 [MDN9].
  - CSS는 `margin-inline-start`, `padding-inline-end` 등 **[CSS Logical Properties](https://developer.mozilla.org/en-US/docs/Web/CSS/Guides/Logical_properties_and_values)**로 작성해 향후 RTL(아랍어 등) 확장 비용을 줄인다 [WD9, MDN9].
  - 글로벌 공개 방에서는 사용자 요청 시 온디맨드 **AI 메시지 번역**(메시지 ID + 타깃 언어 키로 Redis/DB 캐싱)을 제공한다.

### 4.6 관측성·보안·운영 기반

- **관측성(Observability)**: OpenTelemetry(Hono HTTP, Socket.IO 이벤트, Prisma 쿼리 분산 트레이싱), 핵심 지표 대시보드(동시 접속 소켓 수, 메시지 저장→수신 E2E p95/p99 지연, Redis Stream lag, DB 커넥션 풀 점유율, 푸시 성공률), Sentry 프론트/백엔드 에러 트래킹. 프론트엔드에서는 현재 로컬 실행·수치 출력만 지원하는 `app/scripts/measure-bundle.mjs`에 200KB 실패 임계치를 추가하고 `app/lighthouserc.cjs`와 함께 **CI 자동 하드 게이트로 신규 구축** [WD1, MDN1]하는 한편, PR #1(E3)의 `web-vitals` 기반 **실사용자(RUM) Core Web Vitals(LCP·CLS·INP)** 필드 측정을 연계한다 [WD3].
- **인증·보안 고도화**: OAuth2(카카오·구글·깃허브) 및 **Passkey([WebAuthn](https://developer.mozilla.org/en-US/docs/Web/API/Web_Authentication_API) + 로그인 폼 조건부 UI 자동완성)** 도입 [WD11, MDN11], Nonce/Hash 기반 **[Strict CSP](https://web.dev/articles/strict-csp)**·**[Trusted Types](https://web.dev/articles/trusted-types)** 및 첨부파일 전용 분리 도메인 서빙(XSS 격리) [WD12, MDN12], 개인정보 파기 스케줄러(휴면·탈퇴 계정 및 만료 세션 자동 정리).

### 4.7 모던 웹 플랫폼 중장기 고려 사항 (`web.dev` / `MDN` 기준 보완)

모아의 "설치 없는 초경량 웹 커뮤니티" 정체성을 Phase 1~3까지 유지하기 위해, `web.dev` 및 `MDN Web Docs` 기준으로 다음 **5가지 웹 플랫폼 아키텍처 과제**를 중장기 설계에 추가 반영한다.

1. **실사용자(RUM) Core Web Vitals(특히 INP) 및 메인 스레드 예산 관리** [WD3, WD4, MDN2]
   - **현행 공백**: 현행 로컬 검증 도구(`app/scripts/measure-bundle.mjs`는 200KB 실패 강제 없이 수치만 출력, `app/lighthouserc.cjs`는 로컬 실행 기준 모바일 Lighthouse ≥ 0.9)는 CI 자동 게이트가 아직 미구성 상태일 뿐 아니라 초기 로딩(Lab) 중심 지표여서, 수백 명이 동시에 대화하는 방에서의 입력 지연·가상화 스크롤·이모지 피커·AI 드로어 스트리밍 시 발생하는 **상호작용 병목**을 잡지 못한다.
   - **적용 방안**: `measure-bundle.mjs`(200KB 임계치 실패 추가)와 `lighthouserc.cjs`를 CI 하드 게이트로 승격하는 한편 [WD1], `web.dev`의 [Web Vitals 필드 측정 가이드](https://web.dev/articles/vitals-field-measurement-best-practices) 및 PR #1(E3) 수집 파이프라인에 따라 실사용자 p75 기준 **[INP(Interaction to Next Paint) ≤ 200ms](https://web.dev/articles/inp)**를 성능 예산에 편입한다 [WD3]. 50ms를 초과하는 롱 태스크(마크다운·코드 하이라이팅, 대량 메시지 하이드레이션, 클라이언트 검색, MLS 암복호화)는 **[`scheduler.yield()`](https://developer.mozilla.org/en-US/docs/Web/API/Scheduler/yield)**로 분할하거나 **[Web Workers API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API)**로 오프로드하고 [WD4, MDN2], 접힌 스레드·오프스크린 UI에는 **[`content-visibility: auto`](https://web.dev/articles/content-visibility)**를 적용해 메인 스레드 렌더링 비용을 억제한다 [WD4].
2. **실시간 채팅·가상화 목록 특화 웹 접근성(a11y) 체계화** [WD10, MDN10]
   - **현행 공백**: 자동화된 Lighthouse 접근성 점수(≥ 0.9)만으로는 실시간 메시지 스트림과 복합 오버레이(스레드, 이모지 피커, AI 패널)의 스크린리더·키보드 사용성을 보장할 수 없다.
   - **적용 방안**: 채팅 메시지 피드에 **[ARIA `role="log"`](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Roles/log_role)**와 **[`aria-live="polite"`](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Guides/Live_regions)**를 적용하되, 초당 다건 메시지 폭주 시 스크린리더 음성 큐가 마비되지 않도록 알림 디바운스/요약 공지(및 사용자 라이브 리전 음소거 토글)를 설계한다 [MDN10]. 모달·드로어·이모지 피커 열림 시 배경 비활성화에 HTML **[`inert`](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Global_attributes/inert)** 속성과 키보드 포커스 복원을 표준화하고 [WD10, MDN10], 애니메이션은 **[`prefers-reduced-motion`](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/At-rules/@media/prefers-reduced-motion)**을 준수하며 [WD10, MDN10], 이미지 첨부 시 대체 텍스트(`alt`) 입력(및 Phase 2 AI 자동 설명 보조)을 제공한다 [WD10].
3. **클라이언트 스토리지 축출(Eviction) 대비 복구 및 멀티 탭 코디네이션** [WD7, MDN6, MDN7]
   - **현행 공백**: Phase 1의 IndexedDB 오프라인 캐시·아웃박스 큐 및 Phase 3의 MLS E2EE 키는 브라우저 디스크 압박 시 LRU 기반 **Best-effort 축출(Eviction)**로 예고 없이 삭제될 수 있으며, 사용자가 모아를 다중 탭으로 열 경우 중복 Socket.IO 연결·리프레시 토큰 회전 레이스·IndexedDB 쓰기 충돌이 발생한다.
   - **적용 방안**: [MDN Storage quotas and eviction criteria](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)에 따라 `navigator.storage.estimate()`로 저장소 점유율을 감시하고 **[`navigator.storage.persist()`](https://developer.mozilla.org/en-US/docs/Web/API/StorageManager/persist)** 승격을 요청하되, **`persist()`는 브라우저 휴리스틱(설치·참여도 등)이나 사용자 거절로 `false`를 반환할 수 있고 수동 사이트 데이터 삭제도 막지 못하므로 데이터 보존의 보장으로 취급하지 않는다** [WD7, MDN6]. 따라서 다음 실패·복구 경로를 필수로 설계한다.
     - **오프라인 캐시·아웃박스 복구**: 오프라인 메시지 캐시는 언제든 서버 DB에서 재구축할 수 있는 휘발성 계층으로 취급한다. `persist()` 거부·축출·`QuotaExceededError`로 미전송 아웃박스가 유실되거나 기록에 실패하면 즉시 UI에 실패 상태를 알리고, 재연결 시 PostgreSQL 기준 증분 재동기화(`afterSeq` 커서, PR #1 B2)와 `MessageSendKey`(7일 유지, PR #1 B1) `clientId` 멱등 재전송으로 정합성을 복구한다. 오프라인 아웃박스의 자동 재전송 보관 상한도 `MessageSendKey`와 동일한 **7일**로 맞추고, 7일 초과 미전송 항목은 만료 상태로 전환해 사용자 명시적 재전송(신규 `clientId`)만 허용한다.
     - **Phase 3 E2EE 키 백업·복구(필수 전제)**: `persist()`가 거부되거나 IndexedDB가 초기화되더라도 대화 복구가 가능하도록 **사용자 패스프레이즈/복구 키 기반 암호화 서버 백업 및 타 기기 교차 검증 재동기화**를 E2EE 활성화의 필수 요건으로 두고, `persist()` 거부·미백업 상태에서는 지속적 백업 경고를 노출한다.
     - **멀티 탭 코디네이션**: PR #1(A1)의 인증 직렬화를 확장해 **[Broadcast Channel API](https://developer.mozilla.org/en-US/docs/Web/API/Broadcast_Channel_API)**로 로그인/로그아웃·읽음 커서·아웃박스 상태를 전 탭에 즉시 동기화하고, **[Web Locks API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API)**로 토큰 회전 및 IndexedDB 동기화 임계 구역을 직렬화(고부하 시 단일 리더 탭 소켓 공유 검토)한다 [MDN7].
4. **모던 웹 보안 심층 방어: Trusted Types, 임베드 격리, Web Crypto & Cross-Origin Isolation** [WD12, WD13, MDN8, MDN11, MDN12, MDN13]
   - **현행 공백**: 마크다운·링크 프리뷰(Phase 1), 웹사이트 임베드 위젯/SDK(Phase 3), `OpenMLS` WASM 및 WebRTC E2EE(Phase 3)가 도입되면 기존 서버 측 검증·기본 CSP만으로는 DOM XSS·호스트 페이지 간 경계 침범·암호 키 노출을 막기 어렵다.
   - **적용 방안**:
     - **DOM XSS 차단**: Nonce/Hash 기반 **Strict CSP**에 **[Trusted Types API](https://developer.mozilla.org/en-US/docs/Web/API/Trusted_Types_API)**(`require-trusted-types-for 'script'`)와 DOMPurify 정책을 결합해 마크다운·링크 렌더링의 DOM 싱크 주입을 원천 봉쇄한다 [WD12, MDN12].
     - **임베드 위젯 보안 경계**: Phase 3 임베드 SDK는 최소 권한 **[`<iframe sandbox>`](https://web.dev/articles/sandboxed-iframes)**, **[`Permissions-Policy`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Permissions_Policy)**(마이크·카메라·클립보드 명시적 위임), 엄격한 **[`window.postMessage()`](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage)** `origin` 화이트리스트 검증을 기본 계약으로 둔다 [WD13, MDN13].
     - **E2EE 키 보호 & 교차 출처 격리**: 브라우저 암호 키는 **[`SubtleCrypto`](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto)**의 비추출 [`CryptoKey`](https://developer.mozilla.org/en-US/docs/Web/API/CryptoKey)(`extractable: false`)로 보호한다 [MDN11]. 향후 `OpenMLS` WASM 등에서 멀티스레드(`SharedArrayBuffer`)가 필요할 경우 **[`COOP`/`COEP`](https://web.dev/articles/coop-coep)** 기반 **Cross-Origin Isolation**을 적용하되, 외부 OAuth 팝업·R2 미디어/외부 OG 이미지 로딩과의 호환성(`COEP: credentialless` 또는 CORS/CORP 헤더)을 사전 검증한다 [WD13, MDN13].
5. **Web Platform Baseline 기반 점진적 향상(Progressive Enhancement) 거버넌스** [WD14, MDN14]
   - **현행 공백**: 로드맵에 포함된 WebTransport, Declarative Web Push, Badging API, Background Sync, Trusted Types, `scheduler.yield()`, WebRTC Encoded Transforms 등은 Chromium·Safari·Firefox 간 지원 격차가 존재해 무분별한 도입 시 특정 브라우저 장애나 폴리필 번들 비대화를 초래한다.
   - **적용 방안**: `web.dev`·MDN의 **[Baseline](https://web.dev/baseline)**(`Widely available` vs `Newly available` / `Limited availability`)을 웹 API 채택 게이트로 공식화한다 [WD14, MDN14]. 코어 채팅(열람·전송·인증)은 `Widely available` 기능만으로 100% 완결되도록 유지하고, `Newly`/`Limited` API는 런타임 Feature Detection 기반 **[점진적 향상(Progressive Enhancement)](https://developer.mozilla.org/en-US/docs/Glossary/Progressive_Enhancement)**과 무손실 폴백(예: WebTransport → WebSocket, Background Sync → 앱 재진입 시 IndexedDB 아웃박스 플러시, `scheduler.yield()` → `setTimeout` 분할)을 의무화해 폴리필로 인한 `<200KB` 예산 훼손을 차단한다 [WD14, MDN14].

---

## 5. 단계별 중장기 로드맵 제안

### 전체 진화 흐름

```mermaid
flowchart LR
    P0["현행 MVP\nSQLite · 단일 Socket.IO\n초경량 <200KB 웹"]
    P1["Phase 1 (3~6개월)\n수평 확장 기반 & 커뮤니티 완성\nPostgreSQL · Redis Streams\n미디어 · RBAC · PWA/Web Push"]
    P2["Phase 2 (6~12개월)\nAI 지식화 & 모바일·글로벌\nAI 캐치업 · 하이브리드 검색\nAI 모더레이션 · Capacitor · i18n"]
    P3["Phase 3 (12개월+)\n플랫폼·생태계 & 수익화\nLiveKit 음성 · 선택형 MLS E2EE\n임베드 SDK · MCP/봇 · Pro/B2B"]

    P0 --> P1 --> P2 --> P3
```

### Phase 1 (3~6개월): 확장 기반 전환 & "쓸 만한 공개 커뮤니티" 완성

- **목표 (North Star)**: 단일 노드 한계를 제거하고, 실제 스터디·취미·행사 커뮤니티가 일상적으로 정착할 수 있는 핵심 소통·안전·접근성 기능을 완성한다.
- **일정·인력 가정 및 선행 의존관계**:
  - **인력·규모 가정**: 3~6개월 일정은 백엔드 1~2명 + 프론트엔드 1명(전담 **2~3명**) 기준 산정이다. **1인 개발 체제에서는 6~9개월**을 가정하거나, 핵심 확장 기반(Phase 1-A) 이후 커뮤니티 부가 기능(스레드·리액션·R2 미디어 등)을 순차 축소·이월해야 한다.
  - **PR #1(`docs/design-improvement.md`) 선행 의존관계**: Phase 1 본격 착수 전(또는 초기 4~6주 Phase 1-A)에 PR #1의 단기 기반 작업이 선행·연계되어야 한다.
    - **인증·세션(A1·A2·B3)**: 멀티 탭 refresh 직렬화(`Web Locks` + `BroadcastChannel` + 서버 10초 유예 구간 `Session.replacedById`), 401/소켓 자동 복구, 연결 중 재인증(`auth:refresh`).
    - **메시지 신뢰성(B1·B2)**: 비파티션 별도 테이블 **`MessageSendKey`**(`PRIMARY KEY (senderId, clientId)`, **7일 유지**), 방 내 순번(`Room.lastSeq`, `Message.seq`), `session:ready { rooms: [{ roomId, lastSeq }] }` 및 **`GET /api/rooms/:id/messages?afterSeq=<seq>&limit=100`** 증분 재동기화(공백 0~100건 1회·101~500건 최대 5회·501건 이상 최신 500건+경계).
    - **보안·관측성·확장 추상화(D1·D4·E1·E3·F7·H1)**: 전송/방 생성/가입 Rate Limit, Strict CSP(Report-Only → Enforce; 메인 앱 `frame-ancestors 'none'` vs Phase 3 임베드 전용 응답 분리), 단일 노드 동기 제외 방(`pending`/`revoked`/`exp:<버킷>`), `web-vitals` RUM(LCP·INP·CLS) 수집, 기본 접근성(문서 제목·포커스·`prefers-reduced-motion`), 상태 저장소 인터페이스(`RevocationStore`·`RateLimitStore`·`Broadcaster`) 분리.
  - **DB(SQLite → PostgreSQL) 및 Redis 전환 트리거 조건 (PR #1 C7·H1 연계)**: 초기 소규모 검증 단계에서는 PR #1 C7의 SQLite WAL + H1 추상화로 운영 단순성을 유지하되, 아래 조건 중 하나 이상 충족 시 전환을 실행한다.
    1. **다중 API 인스턴스 배포 필요**: 무중단 롤링 배포·고가용성(HA) 요구 또는 단일 노드 동시 접속 **1,500~2,000+ 소켓** 근접.
    2. **SQLite 쓰기 경합 한계 도달**: SQLite WAL 환경에서도 동시 쓰기 증가로 `SQLITE_BUSY` 또는 DB 쓰기 지연 p95 > 50ms가 반복 관측될 때.
    3. **기능 선행 요건 도래**: BullMQ 비동기 푸시 팬아웃, 단일 방 동시 300명+ 대형 공개 방 운영, 또는 Phase 2 `PGroonga`+`pgvector` 검색 착수 직전.

| 트랙 | 핵심 이니셔티브 | 세부 실행 항목 |
| --- | --- | --- |
| **아키텍처·인프라** | DB·실시간 수평 확장 전환 | ① (전환 조건 충족 시) SQLite → **PostgreSQL** (`@prisma/adapter-pg`, PgBouncer) 마이그레이션(Phase 1은 비파티션 `Message` 유지, PR #1 **`MessageSendKey`**(7일 유지)·`Room.lastSeq`/`Message.seq`·기존 `cuid()` 안정 ID 그대로 계승, 신규 자식 테이블에 `messageCreatedAt` 선행 추가, `MessageRepository` 추상화) [D2, D6] ② **`@socket.io/redis-streams-adapter`**(TLS/ACL 격리) + `connectionStateRecovery` 활성화, **`MessageOutbox`** 및 **`afterSeq` DB 증분 재동기화·주기적 고수위(`lastSeq`) 비교** 결합 [T1, T8] ③ `session.ts`/`socket.ts` **PostgreSQL 단일 권위 `RevocationState`/`NodeDeliveryLease`(미반영 노드 리스 갱신 원자적 차단) + `revocation:fence` ACK 배리어 + 각 노드 `deliverLocal()` 로컬 송신 게이트(장애 시 fail-closed 송신 차단)** 리팩터링(완전 공개 방 예외 시 `emit` 호출 $O(1)$ / 네트워크 팬아웃 $O(N)$ 구분) ④ Redis 분산 Rate Limit ⑤ BullMQ 워커, OpenTelemetry 기본 계측, `measure-bundle.mjs`(200KB 실패 임계치 추가)+`lighthouserc.cjs` **CI 하드 게이트 구축** [WD1] 및 PR #1(E3) 연계 RUM Core Web Vitals(INP) 수집 [WD3] |
| **핵심 커뮤니티 UX** | 대화 밀도와 탐색성 확보 | ① 방 탐색(커서 페이지네이션, 카테고리/태그, 방 제목 검색) ② **게스트 읽기 프리뷰**(로그인 없이 공개 방 열람·SEO 색인, 발언 시 1탭 가입) + 소셜 로그인(카카오/구글) ③ **읽음 커서(Unread 배지)**, `@멘션`, 답장/경량 스레드, 이모지 리액션, 메시지 수정/소프트 삭제 ④ 비공개·초대링크 방 지원 ⑤ 실시간 채팅 접근성 기본기(`role="log"`, `aria-live="polite"`, `inert` 포커스 관리, `prefers-reduced-motion`) [WD10, MDN10] |
| **미디어·알림·PWA** | 모바일 웹 리텐션 확보 | ① **Cloudflare R2 Presigned URL** 이미지/파일 업로드 + WebP/AVIF 썸네일 [WD2]·EXIF 제거·`alt` 대체 텍스트 지원 [WD10] + OpenGraph 프리뷰 ② **PWA**(Manifest, Service Worker 캐싱, IndexedDB 최근 대화 오프라인 캐시·**7일 만료 상한 아웃박스**, `StorageManager.estimate()`/`persist()` 요청 및 **거부·축출 시 UI 실패 안내·`afterSeq` 재동기화 폴백**) [WD5, WD7, MDN4, MDN6] ③ **멀티 탭 동기화**(PR #1 A1 확장: `BroadcastChannel` + `Web Locks` 토큰/캐시 직렬화) [MDN7] ④ **Web Push(VAPID RFC 8292)** [W1, WD6, MDN5] + iOS 버전별(16.4~18.x / 26.0+) 홈 화면 추가 인터랙티브 온보딩 배너 [W2, W6] |
| **신뢰·안전(기본)** | 클린 공개 방 운영 기반 | ① 방장/관리자/모더레이터 RBAC ② 슬로우 모드, 금칙어 필터, 유저 뮤트/강퇴 ③ 신고·차단·임시 숨김 및 `AuditLog` 기록 ④ Nonce/Hash 기반 **Strict CSP**(PR #1 D4 확장) 및 첨부파일 분리 도메인 서빙 [WD12, MDN12] |

- **성공 지표 및 가드레일**:
  - 동시 접속 5,000+ 소켓 부하 테스트에서 메시지 전송→수신 p95 < 150ms.
  - **신뢰성·보안 검증 게이트**:
    - ① **비대칭 Redis 분단(A만 Redis 실패 + B 정상 Redis/heartbeat·지속 리스 갱신 시도 + Outbox 릴레이 지연) 복합 장애 테스트** 및 **검증 완료 직후–`emit` 직전 폐기 커밋 경합 테스트(1,000회 무작위 반복)**에서 PostgreSQL 리스 갱신 차단·단조 시계 리스 만료 fail-closed로 $T_{\text{revoke}}$(최대 1.2초 유한 수렴) 이후 비공개 방 수신 0건 및 PostgreSQL 장애 시 `503`·자동 송신 차단 통과.
    - ② **마지막 메시지 `emit` 실패·무후속·무재전송·연결 유지 테스트**에서 `MessageOutbox` 재발행 및 활성 탭 주기적 `lastSeq` 고수위 비교를 통해 유한 시간(≤ 30초) 내 정확히 1회 복원 통과.
    - ③ 다중 API 노드 롤링 배포 및 Redis Streams `maxLen` 트리밍·복구 실패(`socket.recovered === false`) 강제 유도 시 PR #1 B2 기준(공백 100·250·600건) **`afterSeq` DB 증분 재동기화로 경계 표시 없는 누락 0건** 통과.
  - **성능·품질 가드레일 유지**: CI 하드 게이트(`measure-bundle.mjs` 초기 JS gzip < 200KB, 미디어 뷰어·이모지 피커·스레드 패널 모두 동적 `import()`) [WD1, WD2, MDN1], `lighthouserc.cjs` 모바일 Lighthouse 성능·접근성 ≥ 0.9, 실사용자(RUM) **INP ≤ 200ms (p75)** [WD3], Baseline 기반 Feature Detection 폴백 준수 [WD14, MDN14].
  - 공개 링크 유입 방문자 → 가입·첫 발언 전환율 ≥ 15%, 7일 리텐션(D7) ≥ 25%.

### Phase 2 (6~12개월): AI 지식화·모바일 확장·글로벌 기반 (차별화 확립)

- **목표 (North Star)**: "대화가 지식으로 남는 커뮤니티"라는 모아 고유의 해자를 구축하고, iOS 푸시 제약을 해소하며 글로벌 확장의 토대를 마련한다.

| 트랙 | 핵심 이니셔티브 | 세부 실행 항목 |
| --- | --- | --- |
| **AI 네이티브 차별화** | 대화 → 지식 자동 전환 | ① **`PGroonga` + `pgvector`** RRF 한국어 하이브리드 검색 ② **"놓친 대화 30초 캐치업 요약"** 및 스레드/일일 자동 다이제스트(Strict RAG + 원문 메시지 인용 링크, 권한 상속 + 비학습 정책 명시) ③ **AI 자동 모더레이션**(`omni-moderation` / Llama Guard 워커 파이프라인: 스팸·도배·유해 이미지 사전 블라인드 + 관리자 검토 큐) ④ 온디맨드 AI 메시지 번역(캐싱) 및 첨부 이미지 대체 텍스트(`alt`) AI 보조 [WD10] |
| **모바일 확장** | iOS 푸시 장벽 돌파 | ① **Capacitor**로 현행 React+Vite 앱을 래핑해 iOS App Store / Google Play 출시 ② 네이티브 **APNs / FCM** 푸시 및 앱 배지([Badging API](https://developer.mozilla.org/en-US/docs/Web/API/Badging_API) 병행)·딥링크 통합 [MDN5] ③ 백그라운드 동기화([Background Synchronization API](https://developer.mozilla.org/en-US/docs/Web/API/Background_Synchronization_API) 점진 적용 + 폴백) 및 공유 시트(Web App Manifest [`share_target`](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Manifest/Reference/share_target)) 연동 [MDN4, MDN5, MDN14] |
| **다국어(i18n)** | 글로벌 멀티로케일 준비 | ① **`Paraglide-JS`(또는 `Lingui`)** 도입으로 번들 예산 훼손 없이 한/영/일 3개 국어 지원 ② API 에러 코드 기반 클라이언트 현지화 + 서버 푸시 다국어 템플릿 ③ `Intl`(`DateTimeFormat`·`RelativeTimeFormat`·`Segmenter`) 표준화 및 CSS Logical Properties 정비 [WD9, MDN9] |
| **커뮤니티 구조 & 웹 보안** | 중대형 커뮤니티 수용 | ① 상위 **Space(커뮤니티 공간)** 아래 복수 공개/비공개 채널 묶음 구조 ② 인바운드/아웃바운드 **Webhook 및 봇 API 베타** ③ 방별 활동 분석 대시보드(활성 멤버, 인기 토픽) ④ **Passkey(WebAuthn + Conditional UI 자동완성)** 도입 [WD11, MDN11] 및 **Trusted Types API** 기반 DOM XSS 방어 적용 [WD12, MDN12] |

- **성공 지표 및 가드레일**:
  - 신규/복귀 유저의 AI 캐치업 요약 주간 사용률 ≥ 30%, AI 요약 인용 정확도(사내 평가셋 기준 환각률) < 2%.
  - AI 자동 모더레이션 스팸·유해물 1차 탐지율 ≥ 90%(오탐률 < 2%).
  - Capacitor 모바일 앱 설치 유저의 D30 리텐션이 웹 단독 대비 ≥ 1.5배 달성, 앱 스토어 평점 ≥ 4.4.
  - AI 기능 월간 단위 비용(Unit Cost): 활성 사용자(MAU)당 LLM/임베딩 원가 상한선 통제(증분 요약·배치 캐싱 적용).

### Phase 3 (12개월+): 플랫폼·생태계·프라이버시/멀티모달 확장 및 수익화

- **목표 (North Star)**: 단일 채팅 웹앱을 넘어 외부 웹·에이전트와 연결되는 개방형 커뮤니티 플랫폼으로 도약하고 지속 가능한 수익 모델을 안착시킨다.

| 트랙 | 핵심 이니셔티브 | 세부 실행 항목 |
| --- | --- | --- |
| **실시간 멀티모달** | 경량 음성 허들 & AI 회의록 | ① **LiveKit WebRTC SFU** 연동 경량 보이스 룸/허들(필요 시점에만 지연 로드, 표준 WebRTC API 및 선택형 Encoded Transforms 음성 E2EE 연계) [WD8, MDN8] ② LiveKit Egress + R2 녹음 → 실시간 STT 및 AI 회의록/액션아이템 자동 발행 |
| **차세대 프라이버시** | 선택형 MLS E2EE | ① 1:1 비밀 DM 및 비공개 그룹에 **IETF MLS(RFC 9420)** 기반 E2EE 선택 도입(`OpenMLS` WASM + **Web Crypto API** 비추출 `CryptoKey` + `navigator.storage.persist()` 보조 요청; 멀티스레드 WASM 필요 시 `COOP`/`COEP` 교차 출처 격리 검증) [WD7, WD13, MDN6, MDN11, MDN13] ② `persist()` 거부·데이터 초기화에 대비한 **암호화 키 백업(패스프레이즈/복구 키) 및 타 기기 재동기화 복구 UX** 필수 제공, "E2EE 방에서는 AI 요약/서버 검색 비활성" 투명 고지(공개 방과 명확 분리) |
| **플랫폼·생태계 & 수익화** | B2B2C 임베드 및 Pro 플랜 | ① **웹사이트 임베드 위젯 / JS SDK** (온라인 강의·컨퍼런스·뉴스레터·SaaS에 5줄 코드로 삽입, SSO 연동, 메인 앱 `frame-ancestors 'none'`과 분리된 전용 임베드 CSP 응답·고객사별 허용 출처 + `<iframe sandbox>`·`Permissions-Policy`·`postMessage` 출처 검증 강제) [WD13, MDN13] ② **MCP(Model Context Protocol) / AI 에이전트 플러그인 마켓**(GitHub·Notion·캘린더 자동 연동) ③ 유료화: 커뮤니티 운영자용 Pro/Team 플랜(대용량 AI 요약·커스텀 도메인·고급 모더레이션·장기 아카이빙·전용 Space) |
| **초대규모 인프라** | 대용량·저지연 고도화 | ① PR #1 비파티션 `MessageSendKey`(7일 유지) 그대로 유지 + 기존 `cuid()` 안정 ID(`TEXT`) 불변 기반 `Message` `createdAt` 월별 Range 파티셔닝(`PRIMARY KEY (id, createdAt)`, `UNIQUE (roomId, seq, createdAt)`, 이중 쓰기·청크 백필·자식 복합 FK `DROP`/`NOT VALID`/`VALIDATE` 재구축·역방향 이중 쓰기 롤백 7단계 전환) [D6] 및 콜드 스토리지 아카이빙(R2 Parquet) ② 필요 시 오타 교정 검색용 **Meilisearch** 분리 및 초고트래픽 시 ScyllaDB 등 전용 메시지 스토어 검토 ③ Socket.IO **WebTransport(HTTP/3)** 본격 활성화(WebSocket 폴백 유지) [T3, T4, MDN3] 및 멀티 리전 엣지 최적화 |

- **단계 전환(Go/No-Go) 의사결정 게이트**:
  - **Phase 1 → Phase 2**: 월간 활성 커뮤니티(최소 주 50건 이상 메시지 발생) 100개 이상 확보 및 수평 확장 인프라 안정화 완료.
  - **Phase 2 → Phase 3**: AI 요약·검색 기능의 유료 전환 의향(WTP) 검증 및 외부 웹사이트/교육·행사 파트너 파일럿 10곳 이상 확보.

---

## 6. 주요 리스크 및 의사결정 트레이드오프

| 리스크 영역 | 핵심 충돌 / 위험 | 대응 전략 |
| --- | --- | --- |
| **1. 기능 비대화 vs 초경량 성능** | 미디어·이모지·AI·음성·i18n 추가 시 현행 `<200KB` gzip 번들과 모바일 Lighthouse 0.9+ 및 실사용자 INP가 급격히 무너질 위험 | 현재 수치 출력만 수행하는 `measure-bundle.mjs`에 200KB 실패 임계치를 추가하고 `lighthouserc.cjs`와 함께 CI 하드 게이트로 신규 구축하며 RUM **INP ≤ 200ms(p75)** 모니터링 병행 [WD1, WD3, MDN1]. 채팅 코어 외 모든 기능(이모지 피커, 마크다운/코드 하이라이터, AI 드로어, LiveKit SDK, OpenMLS WASM)은 동적 `import()` [WD2, MDN1] + 무거운 연산은 Web Worker/`scheduler.yield()`로 분리하며 [WD4, MDN2], Baseline 기준 폴리필 최소화 [WD14]. |
| **2. AI 운영 비용 폭증** | 사용자별 실시간 LLM 호출이 늘어날수록 무료 커뮤니티 모델의 마진 붕괴 | 요약은 사용자별이 아닌 **방·시간창 단위 증분 배치 요약 + 캐싱**으로 공유. 모더레이션·임베딩은 저비용 특화 모델/오픈웨이트(Llama Guard 등) 활용, 고급 자연어 RAG 질의는 일일 무료 쿼터 + Pro 플랜으로 티어링. |
| **3. E2EE 범위 오판** | 공개 방까지 E2EE를 무리하게 적용하면 검색·AI 요약·스팸 차단·신규 입문자 이력 조회가 불가능해져 제품 정체성 훼손 | Discord DAVE 사례처럼 공개 텍스트는 운영 인프라 계층의 전송·저장 암호화(TLS + AES-256 적용 목표)로 관리하고, E2EE는 Phase 3 비공개 공간·음성에 한해 선택형 도입. |
| **4. 초기 콜드스타트 (빈 방 문제)** | 불특정 대중 대상 "오픈채팅 디렉터리"만 열어두면 빈 방이 늘어나 초기 이탈 가속 | 링크 공유로 이미 결집된 집단(스터디·강의·컨퍼런스·창작자 팬덤)을 1차 유치하고, 게스트 읽기 프리뷰 + AI 요약 카드의 외부 공유(SNS/블로그 OG 카드)로 오가닉 유입 루프 구축. |
| **5. 국내 규제 및 스팸·어뷰징** | 익명 공개 방의 도배·사기·불법유해물 유입 시 서비스 신뢰 붕괴 및 정보통신망법·PIPA 법적 리스크 | Phase 1부터 RBAC·슬로우모드·신고/임시조치·감사로그·약관 체계를 필수로 탑재하고, Phase 2에서 멀티모달 AI 사전 필터링으로 운영 인력 부담 최소화. |
| **6. 웹 API 파편화·스토리지 축출·임베드 보안 경계** | 최신 웹 API(WebTransport·Background Sync·Trusted Types·COOP/COEP 등)의 브라우저 편차, `persist()` 거부·스토리지 축출, 임베드 위젯의 교차 출처 보안 충돌 | **Baseline** 기반 점진적 향상 및 Feature Detection 폴백을 강제하고 [WD14, MDN14], `navigator.storage.persist()` 거부·축출을 전제로 오프라인 캐시 서버 재구축·아웃박스 실패 경고/재동기화·E2EE 암호화 키 백업 및 멀티 탭 `Web Locks`를 결합하며 [WD7, MDN6, MDN7], 임베드 `sandbox`/`Permissions-Policy` 및 `COEP: credentialless` 호환성 테스트를 릴리스 게이트에 포함 [WD12, WD13, MDN12, MDN13]. |

---

## 7. 참고 자료 및 조사 출처 (References)

### 프로젝트 내부 근거
- [`README.md`](../README.md) — 모아 프로젝트 개요, 실행 환경(Node 24.18, pnpm 10.18), 아키텍처 개요
- [`app/README.md`](../app/README.md), [`app/lighthouserc.cjs`](../app/lighthouserc.cjs), [`app/scripts/measure-bundle.mjs`](../app/scripts/measure-bundle.mjs) — 로컬 Lighthouse 기준(모바일 390×844, 성능·접근성 ≥ 0.9), 프로덕션 초기 JS gzip 번들 실측치(<200KB, 현재 CI 강제 미구성)
- [`app/apps/api/api-spec.md`](../app/apps/api/api-spec.md) — REST/Socket.IO API 계약 및 입력 제한
- [`app/apps/api/prisma/schema.prisma`](../app/apps/api/prisma/schema.prisma), [`app/apps/api/src/lib/db.ts`](../app/apps/api/src/lib/db.ts), [`app/apps/api/src/lib/session.ts`](../app/apps/api/src/lib/session.ts), [`app/apps/api/src/ws/socket.ts`](../app/apps/api/src/ws/socket.ts), [`app/apps/api/src/services/room.service.ts`](../app/apps/api/src/services/room.service.ts) — 현행 스키마·세션 폐기·소켓 브로드캐스트 구조 실측
- PR #1 `docs/design-improvement.md` (단기 개선 트랙 — Canonical 선행 계약) — A1·A2·B3(인증·멀티탭 refresh·연결 중 재인증), B1·B2(비파티션 `MessageSendKey` 7일 유지·`Room.lastSeq`/`Message.seq`·`session:ready`·`afterSeq` 증분 재동기화 및 대형 공백 처리 기준), C7(SQLite WAL), D1·D4(Rate Limit·Strict CSP 및 임베드 전용 `frame-ancestors` 분리), E1(단일 노드 동기 제외 방), E3(`web-vitals` RUM), F7(기본 접근성), H1(상태 저장소 추상화) 선행 의존 연계

### 모던 웹 플랫폼 가이드 (web.dev / MDN Web Docs)

#### GoogleChrome/web.dev
- **[WD1]** web.dev — *Performance budgets 101* & *Performance monitoring with Lighthouse CI* (번들·성능 예산 수립 및 CI 자동 게이트): https://web.dev/articles/performance-budgets-101 , https://web.dev/articles/lighthouse-ci
- **[WD2]** web.dev — *Reduce JavaScript payloads with code splitting* & *Choose the right image format* (라우트·컴포넌트 코드 분할 및 WebP/AVIF 이미지 최적화): https://web.dev/articles/reduce-javascript-payloads-with-code-splitting , https://web.dev/articles/choose-the-right-image-format
- **[WD3]** web.dev — *Web Vitals*, *Interaction to Next Paint (INP)* & *Best practices for measuring Web Vitals in the field* (실사용자 RUM 기준 INP ≤ 200ms p75 측정): https://web.dev/articles/vitals , https://web.dev/articles/inp , https://web.dev/articles/vitals-field-measurement-best-practices
- **[WD4]** web.dev — *Optimize Interaction to Next Paint*, *Optimize long tasks*, *Use web workers to run JavaScript off the browser's main thread* & *content-visibility* (50ms 롱 태스크 분할, `scheduler.yield()`, Web Worker 오프로딩 및 렌더링 최적화): https://web.dev/articles/optimize-inp , https://web.dev/articles/optimize-long-tasks , https://web.dev/articles/off-main-thread , https://web.dev/articles/content-visibility
- **[WD5]** web.dev — *Learn PWA* (*Service workers*, *Caching*, *Offline data*, *Web app manifest* — PWA 설치성·캐싱·오프라인 데이터 설계): https://web.dev/learn/pwa , https://web.dev/learn/pwa/service-workers , https://web.dev/learn/pwa/caching , https://web.dev/learn/pwa/offline-data , https://web.dev/learn/pwa/web-app-manifest
- **[WD6]** web.dev — *Push notifications overview* & *The Web Push Protocol* (Web Push 아키텍처, VAPID 인증 및 만료 구독 처리): https://web.dev/articles/push-notifications-overview , https://web.dev/articles/push-notifications-web-push-protocol
- **[WD7]** web.dev — *Storage for the web* & *Persistent storage* (IndexedDB/Cache API 선택 기준, 스토리지 축출 및 영구 저장 요청): https://web.dev/articles/storage-for-the-web , https://web.dev/articles/persistent-storage
- **[WD8]** web.dev — *Get started with WebRTC* (브라우저 WebRTC 실시간 미디어 아키텍처 기초): https://web.dev/articles/webrtc-basics
- **[WD9]** web.dev — *Learn CSS: Logical Properties* (다국어·RTL 대응 논리적 레이아웃 속성): https://web.dev/learn/css/logical-properties
- **[WD10]** web.dev — *Learn Accessibility* (*Keyboard focus*, *ARIA and HTML*, *Animation and motion*, *Images* — 키보드 포커스, ARIA, 모션 배려, 이미지 대체 텍스트): https://web.dev/learn/accessibility , https://web.dev/learn/accessibility/focus , https://web.dev/learn/accessibility/aria-html , https://web.dev/learn/accessibility/motion , https://web.dev/learn/accessibility/images
- **[WD11]** web.dev — *Create a passkey for passwordless logins* & *Sign in with a passkey through form autofill* (WebAuthn Passkey 등록 및 Conditional UI 자동완성 로그인): https://web.dev/articles/passkey-registration , https://web.dev/articles/passkey-form-autofill
- **[WD12]** web.dev — *Mitigate cross-site scripting (XSS) with a strict Content Security Policy (CSP)* & *Prevent DOM-based cross-site scripting vulnerabilities with Trusted Types* (Nonce/Hash Strict CSP 및 Trusted Types 기반 DOM XSS 방어): https://web.dev/articles/strict-csp , https://web.dev/articles/trusted-types
- **[WD13]** web.dev — *Make your website "cross-origin isolated" using COOP and COEP* & *Play safely in sandboxed IFrames* (WASM 멀티스레드용 COOP/COEP·`credentialless` 및 안전한 샌드박스 iframe 격리): https://web.dev/articles/coop-coep , https://web.dev/articles/sandboxed-iframes
- **[WD14]** web.dev — *Baseline* & *How to think about Baseline and polyfills* (Web Platform Baseline 기준 브라우저 호환성·폴리필 거버넌스): https://web.dev/baseline , https://web.dev/articles/baseline-and-polyfills

#### MDN Web Docs (`mdn/content`)
- **[MDN1]** MDN Web Docs — *Performance budgets* & *Dynamic `import()`* (성능 예산 및 동적 모듈 지연 로딩): https://developer.mozilla.org/en-US/docs/Web/Performance/Guides/Performance_budgets , https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Operators/import
- **[MDN2]** MDN Web Docs — *Web Workers API* & *`Scheduler.yield()`* (백그라운드 스레드 오프로딩 및 메인 스레드 양보): https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API , https://developer.mozilla.org/en-US/docs/Web/API/Scheduler/yield
- **[MDN3]** MDN Web Docs — *WebTransport API* & *WebSocket API* (HTTP/3 QUIC 기반 스트림/데이터그램 전송 및 WebSocket 폴백): https://developer.mozilla.org/en-US/docs/Web/API/WebTransport_API , https://developer.mozilla.org/en-US/docs/Web/API/WebSockets_API
- **[MDN4]** MDN Web Docs — *Progressive web apps*, *Web application manifest*, *`share_target`* & *Offline and background operation* (PWA 매니페스트, 공유 타깃 및 오프라인 동작): https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps , https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Manifest , https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Manifest/Reference/share_target , https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Offline_and_background_operation
- **[MDN5]** MDN Web Docs — *Service Worker API*, *Push API*, *Notifications API*, *Badging API* & *Background Synchronization API* (서비스 워커·웹 푸시·배지·백그라운드 동기화 표준 API): https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API , https://developer.mozilla.org/en-US/docs/Web/API/Push_API , https://developer.mozilla.org/en-US/docs/Web/API/Notifications_API , https://developer.mozilla.org/en-US/docs/Web/API/Badging_API , https://developer.mozilla.org/en-US/docs/Web/API/Background_Synchronization_API
- **[MDN6]** MDN Web Docs — *IndexedDB API*, *Origin private file system (OPFS)*, *Storage quotas and eviction criteria* & *`StorageManager.persist()`* (로컬 데이터 저장, 할당량·축출 규칙 및 영구 저장소 요청): https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API , https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system , https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria , https://developer.mozilla.org/en-US/docs/Web/API/StorageManager/persist
- **[MDN7]** MDN Web Docs — *Broadcast Channel API* & *Web Locks API* (동일 출처 멀티 탭 상태 동기화 및 비동기 락 직렬화): https://developer.mozilla.org/en-US/docs/Web/API/Broadcast_Channel_API , https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API
- **[MDN8]** MDN Web Docs — *WebRTC API* & *Using WebRTC Encoded Transforms* (실시간 미디어 전송 및 `RTCRtpScriptTransform` 기반 브라우저 음성/영상 E2EE): https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API , https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Using_Encoded_Transforms
- **[MDN9]** MDN Web Docs — *`Intl`*, *`Intl.DateTimeFormat`*, *`Intl.RelativeTimeFormat`*, *`Intl.Segmenter`* & *CSS logical properties and values* (표준 국제화 API·CJK 세그멘테이션 및 논리 CSS 속성): https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl , https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/DateTimeFormat , https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/RelativeTimeFormat , https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/Segmenter , https://developer.mozilla.org/en-US/docs/Web/CSS/Guides/Logical_properties_and_values
- **[MDN10]** MDN Web Docs — *ARIA live regions*, *ARIA: `log` role*, *`inert` global attribute* & *`prefers-reduced-motion`* (채팅 로그용 ARIA 역할·라이브 리전, 모달 배경 비활성화 및 모션 축소 존중): https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Guides/Live_regions , https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Roles/log_role , https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Global_attributes/inert , https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/At-rules/@media/prefers-reduced-motion
- **[MDN11]** MDN Web Docs — *Web Authentication API (WebAuthn)*, *Web Crypto API*, *`SubtleCrypto`* & *`CryptoKey`* (패스키 인증 및 브라우저 비추출 암호 키 관리): https://developer.mozilla.org/en-US/docs/Web/API/Web_Authentication_API , https://developer.mozilla.org/en-US/docs/Web/API/Web_Crypto_API , https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto , https://developer.mozilla.org/en-US/docs/Web/API/CryptoKey
- **[MDN12]** MDN Web Docs — *Content Security Policy (CSP)* & *Trusted Types API* (스크립트 실행 제한 및 DOM XSS 방어 표준): https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CSP , https://developer.mozilla.org/en-US/docs/Web/API/Trusted_Types_API
- **[MDN13]** MDN Web Docs — *Cross-Origin-Opener-Policy (COOP)*, *Cross-Origin-Embedder-Policy (COEP)*, *Permissions Policy*, *`<iframe>`* & *`Window.postMessage()`* (교차 출처 격리 및 임베드 위젯 보안 경계 표준): https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cross-Origin-Opener-Policy , https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cross-Origin-Embedder-Policy , https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Permissions_Policy , https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe , https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage
- **[MDN14]** MDN Web Docs — *Baseline (compatibility)* & *Progressive enhancement* (호환성 등급 기준 및 점진적 향상 설계 원칙): https://developer.mozilla.org/en-US/docs/Glossary/Baseline/Compatibility , https://developer.mozilla.org/en-US/docs/Glossary/Progressive_Enhancement

### 공식 표준 및 프로토콜 (RFC / W3C / WebKit)
- **[S1]** IETF RFC 9420 — *The Messaging Layer Security (MLS) Protocol* (2023.07 제정, TreeKEM 기반 $O(\log n)$ 그룹 E2EE 표준; 2026년 GSMA RCS Universal Profile 3.0 적용): https://www.rfc-editor.org/rfc/rfc9420
- **[W1]** IETF RFC 8030 (*Generic Event Delivery Using HTTP Push*) & RFC 8292 (*Voluntary Application Server Identification (VAPID) for Web Push*): https://www.rfc-editor.org/rfc/rfc8030 , https://www.rfc-editor.org/rfc/rfc8292
- **[W2]** WebKit Official Blog — *Web Push for Web Apps on iOS and iPadOS* (홈 화면 추가 Standalone PWA 요건 및 APNs 연동): https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/
- **[W3]** Apple Developer Documentation — *Sending web push notifications in web apps and browsers*: https://developer.apple.com/documentation/UserNotifications/sending-web-push-notifications-in-web-apps-and-browsers
- **[W4]** WebKit Official Blog — *Meet Declarative Web Push* (배터리 효율 및 Service Worker 폴백 개선): https://webkit.org/blog/16535/meet-declarative-web-push/
- **[W6]** WebKit Official Blog — *WebKit Features in Safari 26.0* (iOS/iPadOS 26.0+에서 Manifest 유무와 무관하게 홈 화면 추가 사이트 기본 웹 앱 실행 및 "Open as Web App" 사용자 토글 도입): https://webkit.org/blog/17333/webkit-features-in-safari-26-0/

### 실시간·DB·검색·미디어·모바일·i18n 기술 문서
- **[T1]** Socket.IO Documentation — *Redis Streams Adapter* (`@socket.io/redis-streams-adapter`, Redis 일시 단절 시 스트림 재개, `maxLen` 제한, 페이로드 비암호화/비인증 보안 주의): https://socket.io/docs/v4/redis-streams-adapter/
- **[T2]** Socket.IO GitHub (`socket.io-redis-streams-adapter`) — `maxLen` 트리밍 및 클러스터 샤딩 구성: https://github.com/socketio/socket.io-redis-streams-adapter
- **[T3]** Socket.IO Documentation — *WebTransport* (Socket.IO 4.7+ HTTP/3 QUIC 전송 및 WebSocket 폴백): https://socket.io/get-started/webtransport
- **[T4]** InfoQ / WebTransport 생태계 분석 — QUIC 멀티플렉싱·HOL 블로킹 해소 및 UDP 방화벽 폴백 고려사항 (2025–2026 웹 조사 종합)
- **[T5]** Rocicorp Zero & ElectricSQL & PowerSync — Postgres 기반 Local-First Sync Engine 아키텍처 (Zero `zero-cache`, Postgres Logical Replication, Sync Streams): https://zero.rocicorp.dev/ , https://electric-sql.com/ , https://www.powersync.com/
- **[T6]** Neon / Local-First 생태계 분석 — 클라이언트 SQLite(WASM/OPFS) 및 리액티브 동기화 패턴 (2025–2026)
- **[T7]** Cloudflare Documentation — *Durable Objects* (SQLite 내장 상태형 엣지 객체 및 WebSocket 코디네이션): https://developers.cloudflare.com/durable-objects/
- **[T8]** Socket.IO Documentation — *Connection State Recovery* (`maxDisconnectionDuration`·오프셋 초기화·복구 실패 시 `socket.recovered === false` 처리 한계): https://socket.io/docs/v4/connection-state-recovery/
- **[S2]** OpenMLS & IETF MLS Working Group — Rust 참조 구현체 및 Post-Quantum / Federation 후속 드래프트: https://openmls.tech/ , https://datatracker.ietf.org/wg/mls/documents/
- **[S3]** Discord DAVE Protocol Whitepaper & Engineering Blog — *Every Voice and Video Call on Discord Is Now End-to-End Encrypted* (2026년 3월 2일 음성/영상 MLS E2EE 전면 의무화, 텍스트는 모더레이션 목적 평문 유지): https://daveprotocol.com , https://discord.com/blog/every-voice-and-video-call-on-discord-is-now-end-to-end-encrypted
- **[S4]** Discord Support — *Minimum Client Version Requirements for Voice Chat* & *End-to-End Encryption for Audio and Video*: https://support.discord.com/hc/en-us/articles/38202517173911-Minimum-Client-Version-Requirements-for-Voice-Chat , https://support.discord.com/hc/en-us/articles/21128795325847-End-to-End-Encryption-for-Audio-and-Video
- **[D1]** Discord Engineering Blog — *How Discord Stores Trillions of Messages* (Cassandra 177노드 → ScyllaDB 72노드 전환, p99 읽기 15ms·쓰기 5ms 및 파티셔닝 전략): https://discord.com/blog/how-discord-stores-trillions-of-messages
- **[D2]** Prisma Documentation — *Database Drivers & Driver Adapters* (Prisma 7 순수 TS 런타임, `@prisma/adapter-pg`, `@prisma/adapter-libsql` 및 SQLite WAL/Litestream 마이그레이션 비교): https://www.prisma.io/docs/orm/overview/databases/database-drivers#postgresql
- **[D3]** PGroonga & pgvector 공식 문서 — PostgreSQL 내장 한국어 전문 검색(Zero-ETL) 및 HNSW/`halfvec` 벡터 하이브리드 검색: https://pgroonga.github.io/ , https://github.com/pgvector/pgvector
- **[D4]** PostgreSQL / pgvector 커뮤니티 분석 — BM25 + Dense Vector RRF(Reciprocal Rank Fusion) 하이브리드 RAG 패턴 (2025–2026)
- **[D5]** Meilisearch Documentation — 오타 교정(Typo-tolerance)·자동완성·외부 동기화 트레이드오프: https://www.meilisearch.com/docs
- **[D6]** PostgreSQL Documentation — *Table Partitioning* (파티션 테이블의 `PRIMARY KEY`·`UNIQUE` 제약 내 파티션 키 포함 의무 및 제약 사항): https://www.postgresql.org/docs/current/ddl-partitioning.html
- **[C1]** Cloudflare R2 Documentation — *Presigned URLs* (이그레스 비용 0원, S3 호환 직접 업로드/보안 접근): https://developers.cloudflare.com/r2/api/s3/presigned-urls/
- **[C2]** LiveKit Documentation — *LiveKit Egress* (WebRTC SFU 및 S3/R2 MP4·HLS 녹화 파이프라인): https://docs.livekit.io/egress/
- **[W5]** Capacitor Documentation — React + Vite 웹 앱의 iOS/Android 래핑 및 네이티브 APNs/FCM 연동: https://capacitorjs.com/docs
- **[I1]** Paraglide-JS (inlang) — Vite 빌드 타임 컴파일·트리쉐이킹 기반 초경량 타입 안전 i18n: https://inlang.com/m/gerre34r/paraglide-js
- **[I2]** Lingui Documentation — ~2KB 런타임 및 네이티브 ICU MessageFormat 지원: https://lingui.dev
- **[I3]** react-i18next Documentation — 런타임 딕셔너리·동적 로딩 생태계 비교: https://react.i18next.com/

### 시장·경쟁사·AI·규제 동향
- **[M1]** Discord 플랫폼 현황 (2025–2026 시장 조사 종합) — 글로벌 MAU 2억+, DAU 9,000만+, 비게임 용도 50%+ 및 Nitro 구독 수익 구조
- **[M2]** Discord 공식 사이트 & 블로그 — 커뮤니티·음성·앱 생태계: https://discord.com/
- **[M3]** Slack / Business of Apps 시장 조사 종합 (2025–2026) — DAU 4,200~4,700만, MAU 7,500~8,000만, 유료 고객사 20만+
- **[M4]** Salesforce / Slack 공식 발표 — Slack AI, Slackbot 에이전트 및 MCP 기반 자동화 워크플로 전환: https://slack.com/features/ai
- **[M5]** 국내 커뮤니티 플랫폼 분석 (2025–2026, TechM·CEO스코어데일리·오픈애즈 등 종합) — 카카오톡 오픈채팅·네이버 오픈톡·네이버 밴드의 연결 방식·정보 구조·차별점
- **[M6]** 국내 오픈채팅·오픈톡 한계 분석 — 실시간 채팅 휘발성, 정보 검색 취약, 익명성 기반 스팸/도배/테러 및 악플화 이슈
- **[M7]** 커뮤니티·팀 채팅 툴 비교 (Discord, Slack, Matrix/Element, Zulip, 2025–2026) — 가격/이력 제한·데이터 주권·연합 프로토콜 포지셔닝: https://spec.matrix.org/ , https://element.io/
- **[M8]** Zulip 공식 문서 — 채널+토픽 이중 스레딩 및 오픈소스 비동기 협업 포지셔닝: https://zulip.com/
- **[M9]** ZEP (젭) 공식 사이트 및 국내 활용 사례(2025–2026, 매일경제·교육부/ZEP School 등 종합) — 무설치 웹 링크 진입(Zero Friction), 근접/소그룹 채팅, 교육·공공·채용 박람회 활용: https://zep.us/
- **[M10]** 한국컴퓨터교육학회·정신간호학회 등 국내 연구 사례 — ZEP 소그룹 채팅·인터랙티브 퀴즈 기반 교육 및 상담 훈련 적용 성과
- **[A1]** Slack AI / 엔터프라이즈 RAG 아키텍처 분석 — 워크스페이스 원문 기반 Strict RAG, 출처 인용 링크, 일일 다이제스트 및 Zero-Data Training 정책
- **[A2]** G2 / 엔터프라이즈 채팅 AI 트렌드 (2025–2026) — 스레드/허들 요약, 자연어 검색 답변, 자연어 워크플로 생성
- **[A3]** 권한 상속 RAG(Permission-Aware RAG) 아키텍처 패턴 — 비공개 채널 접근 제어와 AI 검색 경계 유지
- **[R1]** OpenAI Moderation Guide (`omni-moderation-latest` 텍스트+이미지 멀티모달 모더레이션): https://platform.openai.com/docs/guides/moderation
- **[R2]** Meta Llama Guard — 오픈웨이트 LLM 기반 커스텀 정책 가드레일 모델: https://www.llama.com/docs/model-cards-and-prompt-formats/llama-guard-3/
- **[R3]** 국내 개정 정보통신망법(허위조작정보·불법유해정보 관리) 관련 보도 종합(2025–2026, 뉴스핌·경기방송 등) — 사적 1:1/단체 대화 vs 불특정 다수 공개 오픈채팅방의 규제 구분
- **[R4]** 국내 대형 플랫폼 자율규제 및 AI 모더레이션 도입 동향 — 신고·임시조치·운영 정책 및 자동 필터링 활용 사례
- **[R5]** Perspective API Official Sunset Announcement — 2026년 2월 신규 요청 마감 및 2026년 12월 31일 공식 서비스 종료 공지(중장기 스택 제외 근거): https://perspectiveapi.com/
