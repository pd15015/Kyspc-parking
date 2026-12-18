# KYSPC 주일 비전파킹/약속의 땅 주차 스탬프

코이노스영생장로교회(KYSPC) 비전파킹/약속의 땅 주차장을 주일마다 이용하는 성도님을 위한 **4회 스탬프 쿠폰** 웹앱입니다.
주차장 현장의 QR 코드(또는 NFC)를 스캔해 이름·전화번호를 한 번 입력하면,
주일마다 스탬프가 하나씩 쌓이고 **4개를 모으면 “🎉 샬롬 카페 쿠폰 1장”** 이 발급됩니다.

- 앱 주소: `https://pd15015.github.io/Kyspc-parking/`
- 현장 QR 카드: `poster.html` (인쇄용 A4) · QR 이미지 `assets/parking-qr.png` · 카드 이미지 `assets/kyspc-parking-qr-card.png`
- 백엔드: Google Sheets + Apps Script 웹앱 (`/exec`, 실행: 스크립트 소유자 / 액세스: 모든 사용자)
- 구글 시트: `KYSPC_주차쿠폰_데이터` (탭 `Members`, `Logs`, `Settings`)

## 화면

1. **본인 확인** — 이름 + 전화번호(숫자 10자리 또는 뒤 4자리). 처음 한 번 입력하면 브라우저 `localStorage`에 저장되어 다음 주일부터는 원터치로 적립됩니다. 10자리 전체를 넣든 뒤 4자리만 넣든 **이름 + 뒤 4자리**로 같은 분으로 인식합니다.
2. **스탬프 카드** — 4칸 스탬프. `스탬프 적립하기` 버튼.
   - 서버 기준 **America/New_York 날짜**로 같은 날 1인 1회만 적립됩니다.
   - `Settings.sunday_only`(기본 `true`)가 켜져 있으면 **주일(일요일)에만** 적립됩니다.
3. **쿠폰 카드** — 스탬프 4/4 달성 시 “🎉 샬롬 카페 쿠폰 1장” 카드가 나타납니다.
   - **쿠폰 사용 완료 (샬롬카페 확인)** → 확인창 → `REDEEM` 기록, 스탬프가 0/4로 리셋되어 다음 4회를 새로 시작합니다.
4. **관리자** — 오른쪽 위 `관리자` → PIN 입력 → 현황·설정(주일 전용 토글)·성도별 스탬프·최근 적립/사용 내역·개별 삭제/전체 초기화.
   - 관리자 PIN은 공개 페이지에 적지 않았습니다. 값은 시트 `Settings.admin_pin` 에 있습니다.

## 시트 구조

`Members`

| member_key | name | phone | stamps | total_parks | coupons_redeemed | last_park_date | updated_at |
|---|---|---|---|---|---|---|---|
| `홍길동\|0214` | 홍길동 | 5715550214 | 2 | 2 | 0 | 2026-12-20 | 2026-12-20 11:42:10 |

`Logs`

| timestamp | date_ny | member_key | name | phone | action | note |
|---|---|---|---|---|---|---|
| 2026-12-20 11:42:10 | 2026-12-20 | `홍길동\|0214` | 홍길동 | 5715550214 | STAMP | 스탬프 2/4 |
| 2026-12-27 12:05:00 | 2026-12-27 | `홍길동\|0214` | 홍길동 | 5715550214 | REDEEM | 쿠폰 사용 완료 · 샬롬 카페 쿠폰 1장 |

`Settings` (key | value) — 시트에서 값을 고치면 다음 요청부터 바로 적용됩니다.

| key | 기본값 | 설명 |
|---|---|---|
| `admin_pin` | (시트에 설정) | 관리자 PIN. 텍스트로 입력하세요 |
| `coupon_title` | `샬롬 카페 쿠폰 1장` | 쿠폰 이름 |
| `stamps_required` | `4` | 쿠폰 발급에 필요한 스탬프 수 |
| `sunday_only` | `true` | `true`면 주일(일요일)에만 적립. 평일 테스트 때는 `false` |

## API (`/exec`)

GET·POST 모두 지원하고, GET 에 `callback=함수명` 을 주면 JSONP 로 응답합니다.

| 요청 | 설명 |
|---|---|
| `?api=status&name=..&phone=..` | 본인 스탬프 현황 + 설정. 이름·전화번호가 없으면 설정만 |
| `?api=stamp&name=..&phone=..` | 스탬프 1개 적립. 같은 날 중복·주일 아님·쿠폰 대기 중이면 거절 |
| `?api=redeem&name=..&phone=..` | 4/4 쿠폰 사용 완료 처리. `REDEEM` 기록 후 스탬프 0으로 리셋 |
| `?api=admin_list&pin=..` | 전체 성도 현황 + 최근 내역(최대 200건) + 설정 + 통계 |
| `?api=admin_delete&pin=..&member_key=..` | 성도 1명의 스탬프·내역 삭제 |
| `?api=admin_delete&pin=..&log_row=..` | 내역 1건 삭제 |
| `?api=admin_delete&pin=..&all=true` | 전체 초기화 |
| `?api=admin_settings&pin=..&sunday_only=true\|false` | 설정 변경 (`stamps_required`, `coupon_title` 도 가능) |

## 이 저장소의 `apps-script/Code.gs`

배포본과 같은 코드이며, 공개 저장소이므로 **관리자 PIN 기본값은 `ADMIN_PIN_HERE`** 자리표시자로 바꿔 두었습니다.
실제 값은 시트 `Settings.admin_pin` 이 기준입니다. 수정한 코드를 다시 배포할 때는
`배포 관리 → 수정 → 새 버전` 으로 올리면 `/exec` 주소가 그대로 유지됩니다.

## 운영 메모

- GitHub Pages 는 저장소 **Settings → Pages → Deploy from a branch → `main` / `(root)`** 로 켭니다.
- 시트는 "나만 보기"로 두어도 됩니다. 성도 정보는 웹앱 API 로만 오갑니다.
- QR 카드 PNG 재생성: `python3 exports/kyspc-parking/make_qr.py` (작업 환경)
- NFC 태그에는 `https://pd15015.github.io/Kyspc-parking/` 주소를 NDEF URL 로 쓰면 QR 과 똑같이 동작합니다.
