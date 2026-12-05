# 실사용자 성능 지표 수집 (E3)

`docs/design-improvement.md`의 E3 구현 문서다. 브라우저가 LCP, INP, CLS와 앱 고유 지표(전송 → ack 왕복, 재연결 후 공백 채우기)를 API로 보내고, API는 G3의 `metrics` 지표에 **등록된 버킷과 닫힌 라벨**로만 기록한다. 서버가 기록한 숫자는 기존 `metrics` 로그 줄로 나간다(`METRICS_LOG_INTERVAL_MS`).

## 1. 켜는 방법 (기본은 꺼짐)

수집은 운영자가 두 곳을 모두 켜야 동작한다. 하나만 켜면 저장되지 않는다.

| 위치 | 설정 | 기본 | 의미 |
| --- | --- | --- | --- |
| API | `WEB_VITALS_ENABLED=true` | `false` | 꺼져 있으면 `POST /api/web-vitals`가 다른 모르는 경로처럼 `404 NOT_FOUND`만 돌려준다. 본문을 읽지도, 기록하지도 않는다. |
| API | `WEB_VITALS_MAX_BATCHES_PER_MINUTE` | `600` | 프로세스 전체에서 1분에 받는 묶음 수의 상한. 넘으면 `429` + `Retry-After`. |
| 웹(빌드 시) | `VITE_WEB_VITALS=true` | 꺼짐 | 정확히 `true`일 때만 켠다. 다른 값은 모두 꺼짐이다. |
| 웹(빌드 시) | `VITE_WEB_VITALS_SAMPLE_RATE` | `0.1` | 보고할 페이지 로드의 비율, `(0, 1]`. 읽을 수 없는 값(`0`, `abc`, `1.5`)이면 **꺼진 상태**로 둔다. |

- 표본은 **페이지 로드 단위**로 뽑는다. 로드 시작 때 한 번 정하고, 뽑힌 로드는 그 로드의 모든 지표를 보내고 뽑히지 않은 로드는 아무것도 보내지 않는다. 메시지를 많이 보내는 세션이 분포를 끌어당기지 않게 하려는 것이다.
- 뽑히지 않은 로드(와 꺼진 빌드)는 `web-vitals` 청크를 내려받지도 않는다. attribution 빌드는 별도 청크(약 5 KB gzip)이고 뽑힌 로드에서만 동적으로 불러온다.
- 의존성: `web-vitals@6.2.3`(정확 버전)을 `apps/web`에 추가했다. `pnpm-lock.yaml`이 8줄 바뀐다.

## 2. 무엇을 모으나

| 지표 | 라벨 | 단위 | 버킷 상한(`le`) |
| --- | --- | --- | --- |
| `web_vitals.lcp` | `page` | ms | 500, 1000, 1500, 2000, **2500**, 3000, **4000**, 6000 |
| `web_vitals.inp` | `page`, `target` | ms | 50, 100, 150, **200**, 300, **500**, 1000 |
| `web_vitals.cls` | `page` | score | 0.01, 0.05, **0.1**, 0.15, **0.25**, 0.5, 1 |
| `web_vitals.inp_phase` | `phase`, `target` | ms | 10, 25, 50, 100, 200, 500, 1000 |
| `client.send_ack_rtt` | `outcome` | ms | 25, 50, 100, 200, 500, 1000, 2500, 5000, 10000 |
| `client.resync_gap_fill` | `outcome` | ms | 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000 |
| `web_vitals.batches` (counter) | `result` | count | — |

굵은 값은 Core Web Vitals의 "좋음/나쁨" 기준(LCP 2500/4000 ms, INP 200/500 ms, CLS 0.1/0.25)이다. 기준이 버킷 경계이므로 p75 판정이 정확하다(5절).

라벨 값은 아래 닫힌 집합뿐이다. 서버는 이 집합에 없는 값이 오면 묶음 전체를 거부하고, 라벨로 쓰지 않는다. 시리즈 수는 집합의 곱으로 묶이고, 각 지표에 `maxSeries`도 둔다.

| 라벨 | 값 | 비고 |
| --- | --- | --- |
| `page` | `auth`, `room_list`, `room`, `other` | 경로 **모양**만 본다(`/login`, `/signup`, `/rooms`, `/rooms/:id`). id는 버린다. 지표가 보고되는 시점의 경로다. |
| `target` | `text_input`, `button`, `link`, `other` | 상호작용한 요소의 종류. 기기에서 `generateTarget`으로 분류하므로 라이브러리가 CSS 선택자를 만들지 않는다. |
| `phase` | `input`, `processing`, `presentation` | INP의 입력 지연, 처리 시간, 표시 지연. |
| `outcome` (ack) | `ok`, `error`, `timeout` | `error`에는 속도 제한 등 서버가 정상적으로 거절한 응답도 들어 있다. `timeout`은 10초(ack 제한 시간) 값으로 기록되어 마지막 버킷에 쌓인다. |
| `outcome` (resync) | `ok`, `failed` | 아래 3절. |
| `result` | `accepted`, `invalid`, `too_large`, `unsupported_media`, `origin_rejected`, `rate_limited` | 핸들러에 닿은 모든 요청의 결과. |

앱 고유 지표의 정의:

- `client.send_ack_rtt`: `message:send` emit부터 ack 콜백까지의 시간(`socket.ts`). 재전송마다 한 건이다.
- `client.resync_gap_fill`: 재연결 뒤 `session:ready`부터 그 연결의 첫 이어받기 읽기가 끝날 때까지(`RoomSeqSync`). 방 화면을 연 뒤 **두 번째 이후**의 `session:ready`만 잰다(첫 번째는 초기 로드). 첫 시도가 실패하면 `failed`로 한 번 기록하고, 나중에 다른 폴링이 복구해도 다시 기록하지 않는다. 끊겨 있던 시간은 포함하지 않는다.

## 3. 보내지 않는 것 (개인정보 계약)

보내지도, 저장하지도 않는다: 사용자·방·메시지 id, 쿠키, 토큰, URL(경로·query·fragment 포함), 메시지 텍스트, DOM 선택자나 요소 텍스트. 요청을 보낸 주소는 주소당 한도를 세는 프로세스 메모리 안에서만 쓰고(상한 있는 저장소), 로그나 지표에 싣지 않는다.

지키는 방법은 값을 닦는 것이 아니라 **들어올 수 있는 것을 닫는 것**이다.

- 브라우저 `vitals/collector.ts`: 표본을 필드 단위로 다시 만든다(입력을 펼치지 않는다). 이름 붙은 필드가 아니면 호출자가 넘겨도 나가지 않는다. 숫자는 유한 값으로 범위에 맞게 자른다.
- 브라우저 `vitals/index.ts`: 요청은 `credentials: "omit"`(쿠키 없음), `referrerPolicy: "no-referrer"`(페이지 URL이 `Referer`로 새지 않음), `Authorization` 없음, `Content-Type: text/plain`(CORS 안전 목록이라 preflight 없음), `keepalive`, `mode: "cors"`(같은 출처 요청도 실제 `Origin` 유지). attribution 중 쓰는 것은 입력 지연·처리·표시 시간과 UI 범주뿐이고 LCP 요소 URL, 긴 애니메이션 프레임 스크립트 등은 읽지 않는다.
- API `lib/webVitals.ts`: 엄격한 객체(알 수 없는 키가 있으면 묶음 전체 `400`), 열거형 라벨, 지표별 값 범위. 묶음은 전부 받거나 전부 거부한다. 거부 응답에 본문 내용을 되돌리지 않는다.
- API `routes/web-vitals.ts`: 쿠키·`Authorization`을 읽지 않고, DB·세션·소켓에 닿지 않으며, 본문을 로그에 쓰지 않는다. 지표 히스토그램의 버킷 수로만 들어간다.
- 허용 출처 검사(`CORS_ORIGINS`, D3와 같은 규칙)로 다른 사이트의 브라우저가 보내는 것을 `403`으로 거절한다.

## 4. 상한

| 상한 | 값 | 위치 |
| --- | --- | --- |
| 요청 본문 | 4096 B (`413`) | API, 브라우저도 같은 값 |
| 요청당 표본 | 16 | 둘 다 |
| 페이지 로드당 요청 | 30 | 브라우저 |
| 페이지 로드당 표본 | 200 | 브라우저 |
| 요청 간격 | 10 s 이상(페이지가 숨겨질 때의 마지막 전송은 예외, 요청 수 상한은 그대로) | 브라우저 |
| 표본 보관 시간 | 30 s (보이는 채로 오래 열린 탭도 보고) | 브라우저 |
| 주소당 요청 | 분당 30 (`429`) | API |
| 프로세스 전체 요청 | 분당 `WEB_VITALS_MAX_BATCHES_PER_MINUTE` (`429`) | API |

주소당 한도를 먼저 세고, 거절된 주소는 전체 한도를 쓰지 않는다. 한도는 본문을 읽기 전에 센다. 본문을 키우거나 깨뜨려 한도를 피할 수 없다.

## 5. p75 판별과 운영

### 5.1 데이터

`metrics` 로그 줄의 히스토그램은 **프로세스 시작 이후 누적**이다. 버킷은 `le` 누적(`+Inf` = `count`)이다. 어떤 구간의 분포는 그 구간 끝 줄과 처음 줄의 차이다. 프로세스가 재시작하면 누적값이 줄어드니, 줄어든 줄은 "재시작 이후 전부"로 읽는다(재시작 직전 마지막 줄 이후의 표본은 잃는다).

줄에 인스턴스 id가 없다. 인스턴스가 여럿이면 **인스턴스별 로그를 따로** 모아 계산하고(로그 수집기가 붙이는 호스트/파드 라벨로 구분), 같은 입력에 섞지 않는다. 서로 다른 인스턴스의 차이를 빼면 의미가 없다. 같은 지표의 버킷은 인스턴스 사이에서 더해도 된다.

### 5.2 판별 규칙

p75가 기준 `T` 이하 ⇔ `T` 이하 표본이 75 % 이상 ⇔ `buckets["T"] * 4 >= count * 3`. `T`가 버킷 경계이므로 이 비교는 정확하다.

| 판정 | 조건 (구간 합계) |
| --- | --- |
| 좋음 | `le=good` 누적 ≥ ceil(0.75 × count) |
| 개선 필요 | 좋음이 아니고 `le=poor` 누적 ≥ ceil(0.75 × count) |
| 나쁨 | `le=poor` 누적 < ceil(0.75 × count) |
| 판정 보류 | count < 100 |

`page`, `target` 라벨이 있는 지표는 **같은 이름의 시리즈를 모두 더해서** 전체 분포를 만들고, 라벨별 분포는 시리즈 하나씩 본다.

### 5.3 도구

저장소 안의 도구가 위 규칙을 구현한다(`apps/api/src/tools/web-vitals-p75.ts`, 순수 함수는 `lib/histogramQuantile.ts`).

```sh
cd app/apps/api
node --import tsx/esm src/tools/web-vitals-p75.ts [--from-start] [--series] < api.log
```

한 줄에 지표 하나: 표본 수, p75가 들어 있는 구간 `(lower, upper]`, 구간 안 보간값, 판정. 입력의 첫 `metrics` 줄이 기준선이다(로그가 프로세스 시작부터면 `--from-start`). `--series`는 시리즈별로 보여 준다.

```
web_vitals.lcp	samples=200	p75 in (2500, 3000]	estimate=2583.333	rating=needs-improvement
```

도구 없이 한 시리즈의 판정만 보려면 `jq`로 충분하다.

```sh
jq -s --arg k 'web_vitals.lcp{page=room}' --arg le 2500 '
  [.[] | select(.event=="metrics") | .histograms[$k] // {count:0,buckets:{}}]
  | (.[-1].count - .[0].count) as $n
  | ((.[-1].buckets[$le] // 0) - (.[0].buckets[$le] // 0)) as $g
  | {samples:$n, within:$g, p75_within_threshold: (if $n>0 then ($g*4 >= $n*3) else null end)}' api.log
```

### 5.4 근사의 한계 (테스트로 확인한 것)

`lib/histogramQuantile.unit.test.ts`가 무작위 분포 수백 개로 아래를 확인한다.

- **판정은 정확하다.** 기준이 버킷 경계인 한 원본 표본의 nearest-rank p75로 구한 판정과 같다. 경계값 자체(예: 정확히 2500 ms 표본 75 %)는 "좋음"이고, 25 %가 나쁜 꼬리여도 p75는 나빠지지 않는다.
- **p75 *값*은 근사다.** 참값은 `(lower, upper]` 안에 있고, 보간값과 참값의 차이는 그 구간 폭을 넘지 않는다. LCP는 2500–3000 구간에서 최대 500 ms 오차, INP는 200–300 구간에서 100 ms, CLS는 0.1–0.15 구간에서 0.05다. 값이 필요하면 구간 경계를 촘촘히 하는 수밖에 없다(`metrics.ts`).
- p75가 `+Inf` 버킷에 있으면 하한만 안다(LCP 6000 ms 초과 등).
- 기준이 버킷 경계가 아닌 임의의 값으로는 판정하지 않는다(도구가 예외를 던진다).
- **반올림.** 브라우저가 값을 0.1 ms(CLS는 소수 넷째 자리)로 반올림해서 보낸다. 기준 바로 위 값이 기준으로 내려와 "좋음"으로 셀 수 있다. 영향은 기준 ±0.05 ms 안의 표본에 한정된다.

### 5.5 해석할 때 알아 둘 편향

- **단위는 페이지 로드다.** 한 번 열어 오래 쓰는 SPA는 LCP, CLS, INP가 로드당 한 번 나온다. 같은 지표 인스턴스의 이후 변화는 무시한다(숨김 → 복귀 뒤 INP가 나빠져도 첫 값만 센다). 긴 세션의 INP는 낙관적으로 나올 수 있다. bfcache 복원은 새 인스턴스(새 로드)다.
- **`page` 라벨은 보고 시점의 경로다.** 로그인 화면에서 시작해 방으로 이동한 세션의 CLS는 `room`으로 센다. 어디서 움직였는지 알려 주지 않는다.
- **페이지가 숨겨질 때 마지막 전송을 놓칠 수 있다.** 브라우저가 전송 전에 죽거나, 확장 프로그램이 막으면 표본이 빠진다. 느린 기기일수록 빠질 가능성이 높다는 보장은 없다. 방향을 알 수 없는 편향이다.
- **지원하지 않는 브라우저는 보고하지 않아** 표본에서 빠진다(브라우저마다 LCP, INP, CLS 지원 범위가 다르다). 숫자는 "보고한 브라우저들의 p75"다.
- **상한에 걸린 묶음은 사라진다.** `web_vitals.batches{result=rate_limited}`가 0이 아니면 그 시간대의 분포는 일부만 반영한 것이다. 이 지표를 같이 보고, 한도(`WEB_VITALS_MAX_BATCHES_PER_MINUTE`)나 표본 비율을 조정한다.
- **인증 없는 엔드포인트다.** 출처 검사와 상한이 있어도 다른 클라이언트가 값을 지어 보낼 수 있다(브라우저 밖에서는 `Origin`을 마음대로 쓸 수 있다). 분포를 흔들 수는 있지만 개인정보나 권한과는 닿지 않는다. 보안·과금 판단에 쓰는 지표가 아니다.
- **표본 수가 적으면 판정하지 않는다.** 100건 미만의 p75는 잡음이다. 낮은 표본 비율(0.1)로는 트래픽이 적은 서비스에서 구간이 길어진다.
- **재시작 구간 손실.** 프로세스가 재시작하면 마지막 `metrics` 줄 이후의 표본을 잃는다(최대 한 주기, 기본 60 s).
- **`ack_rtt`의 `timeout`**: 값이 10 s로 고정이므로 모든 시리즈를 더한 p75를 끌어올린다. 정상 응답의 속도를 보려면 `outcome=ok` 시리즈를 따로 본다.
- Lighthouse(실험실)와는 다른 값이다. 같은 기준으로 비교하지 않는다(기기, 네트워크, 이력 길이가 다르다).

### 5.6 운영 방법

1. 먼저 API에서 `WEB_VITALS_ENABLED=true`로 켜고, 웹 빌드에서 `VITE_WEB_VITALS=true`와 표본 비율을 정해 배포한다.
2. `web_vitals.batches{result=accepted}`가 늘고 `invalid`, `origin_rejected`, `rate_limited`가 0에 가까운지 본다. `invalid`가 늘면 웹과 API의 계약이 어긋난 것이다.
3. 일 단위로 도구를 돌려 LCP, INP, CLS의 판정을 본다. 회귀는 판정 변화나 구간(`lower`, `upper`) 이동으로 본다.
4. 나쁨/개선 필요가 나오면 `web_vitals.inp_phase`(`target`별)로 입력 지연, 처리, 표시 중 어디가 큰지 본다. 선택자나 요소 단위 원인은 이 경로로 알 수 없다. 로컬에서 Lighthouse와 Performance 패널로 재현한다.
5. 끄려면 API의 `WEB_VITALS_ENABLED`만 `false`로 두면 즉시 저장이 멈춘다(브라우저는 `404`를 받고 계속 보내려 하지만 요청 상한에 묶인다). 다음 웹 배포에서 `VITE_WEB_VITALS`를 뺀다.

## 6. 검증

- API: `lib/webVitals.unit.test.ts`(계약, 라벨 닫힘, 시리즈 상한), `lib/histogramQuantile.unit.test.ts`(p75 판정과 근사 한계), `web-vitals.integration.test.ts`(기본 꺼짐 404, 출처·타입·크기·한도, 거부 시 아무것도 기록하지 않음, 쿠키·토큰·본문이 로그에 없음).
- 웹: `vitals/*.test.ts`(설정 읽기, 범주화, 필드 단위 재구성과 상한, 요청 옵션과 본문), `messageSync.resync.test.ts`(재연결 공백 측정).
- 웹과 API가 같은 묶음 예시(`sharedFixture`)를 각자 테스트한다.
- 실제 브라우저(Chromium 계열 웹뷰)에서 빌드된 앱이 `text/plain`, `Origin`, 쿠키·`Referer`·`Authorization` 없이 LCP 한 건을 보내는 것을 확인했다. 이 웹뷰는 페이지를 떠날 때 `visibilityState`가 `hidden`이 되지 않아 `web-vitals`가 CLS와 INP를 보고하지 않았다. 그 두 지표의 라이브러리 경로는 단위 테스트(라이브러리 모의)로만 확인했다.
