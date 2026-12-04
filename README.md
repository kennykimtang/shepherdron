Shepherdron : 군중 밀집도 자율 안내 드론

[![CI](https://github.com/kennykimtang/shepherdron/actions/workflows/ci.yml/badge.svg)](https://github.com/kennykimtang/shepherdron/actions/workflows/ci.yml)
[![Python](https://img.shields.io/badge/Python-3.12-blue)](https://www.python.org/)

> 드론 영상에서 사람이 몰린 곳을 찾아 보여 주고, 구조물 전개로 대피를 돕는 드론 시스템.
> 연세대학교 26년 2학기 창의제품설계 3분반 2조.

**웹 관제 화면 : https://kennykimtang.github.io/shepherdron/**

---

시연 구성 (2026-12)

```
 드론 카메라 ──▶ T10 조종기 ──USB──▶ 안드로이드 폰 (SkydroidFpv)
                                        │ VDO.Ninja 화면 공유 (LTE/5G)
                                        ▼
                      보는 사람의 브라우저 (GitHub Pages)
                      머리 검출 · 인원 · 밀집도 · 간격 등급 · 녹화

 노트북 ──SSH──▶ Raspberry Pi ──GPIO──▶ L9110 ──▶ 리니어 액추에이터 ×2   (수동 전개)
```

| 항목 | 방식 |
|---|---|
| 영상 | 폰이 인터넷으로 송출하고, 사이트를 열기만 하면 자동으로 붙습니다. 끊기면 다시 붙습니다 |
| 분석 | 보는 기기의 브라우저에서 합니다. 서버가 없습니다 |
| 등급 | 사람 사이 간격으로 매깁니다 (시연용 기준, 공식 기준 아님) |
| 녹화 | 분석 화면 · 원본 영상 · 1초 기록 CSV 를 보는 컴퓨터에 저장합니다 |
| 전개 | **전부 수동**입니다. 조건을 보고 알아서 펴거나 접지 않습니다 |

자율비행(`flight/`), 지상/기체 분리 실행(`shepherdron_ground.py`, `shepherdron_pi.py`),
LED·음성 안내는 위 시연 구성에 들어가지 않습니다. 코드와 문서는 그대로 남겨 두었습니다.

---

시연 순서

1. 드론과 T10 을 켜고 T10 을 폰에 USB 로 꽂아 SkydroidFpv 에 영상이 나오는지 봅니다.
2. 폰 Wi-Fi 를 끄고, VDO.Ninja 앱에서 화면 공유를 고릅니다.
   Stream ID 는 `dronecam_k7m2q9`, 비밀번호와 Room 은 비웁니다.
3. 공유 대상은 SkydroidFpv 하나만 고르고, 앱을 앞에 띄워 둡니다.
4. 아무 기기에서 웹 관제 화면을 엽니다. 영상이 오면 **녹화** 버튼이 나타납니다.

영상이 안 나오면 `https://vdo.ninja/?view=dronecam_k7m2q9` 를 먼저 엽니다.
거기도 안 나오면 폰 송출 문제입니다. 자세한 절차는 [OPERATIONS.md](OPERATIONS.md).

현장에서 주소로 조절하기

| 주소 뒤에 | 뜻 |
|---|---|
| `?id=…` | 다른 Stream ID 의 방송을 받습니다 |
| `?gap=1.2,0.9,0.7,0.5` | 관심 · 주의 · 경계 · 심각이 되는 사람 간격(m, 내림차순) |
| `?det=strict` / `?det=loose` | 검출을 더 깐깐하게 / 느슨하게 |
| `?conf=0.4` | 검출 점수를 직접 지정 |
| `?tiers=0.5,1,1.5,2` | 밀집도 색과 그래프 눈금(명/㎡) |

알아 둘 한계

- 사람 수와 간격은 영상에서 추정한 값입니다. 드론 높이와 각도에 따라 달라집니다.
- Stream ID 는 공개 저장소에 있습니다. 방송하지 않는 동안 남이 같은 이름으로 방송할 수 있습니다.
- 시청자마다 폰이 따로 올리므로, 동시에 보는 사람이 많으면 느려질 수 있습니다.
- 머리 검출 모델은 **비상업 용도만** 됩니다 (AGPL-3.0 + CC BY-NC-4.0).

---

문서

| 문서 | 내용 |
|---|---|
| [TASK_BOARD.md](TASK_BOARD.md) | 파트별 작업 현황 (GitHub Issues/Projects와 연동) |
| [ROADMAP.md](ROADMAP.md) | 4단계 마일스톤 및 간트 차트 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 시스템 구조 : 지상/기체 역할 분담, 링크, 장애 동작 |
| [VISION.md](VISION.md) | 비전 코어 : 파이프라인·캘리브레이션·Pi 배포 |
| [FLIGHT.md](FLIGHT.md) | 비행 제어 : 측지 변환·안전 가드·SITL |
| [PAYLOAD.md](PAYLOAD.md) | 페이로드 : 전개/수축, 기구 방식 선택지 |
| [DEMO.md](DEMO.md) | 시연 운용 : 발표용 관제 화면·PPT 삽입·단축키·한계 |
| [docs/README.md](docs/README.md) | 웹 관제 화면 : 구성 파일·검출·등급·녹화 |
| [OPERATIONS.md](OPERATIONS.md) | 현장 운용 : 비행 절차·ArduPilot 설정·문제 해결 |
| [INDOOR.md](INDOOR.md) | 실내 시연 : GPS 없는 비행·고도 제약·안전 구성 |
| [BOM.md](BOM.md) | 부품 명세 : 구매 링크·호환성 점검·미구매 항목 |
| [PURCHASE.md](PURCHASE.md) | 추가 구매 목록 : 필수 항목·확인 사항·불필요 항목 |
| [WIRING.md](WIRING.md) | 결선 명세 : 배선표·핀맵·조립 순서 |
| [HARDWARE_SPEC.md](HARDWARE_SPEC.md) | 부품 검증 : BOM·추력/전력 예산·검증 근거 |

---

빠른 시작

```bash
git clone https://github.com/kennykimtang/shepherdron.git
cd shepherdron

python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env            # 필요한 값만 수정

# 노트북 웹캠으로 바로 확인
python main.py --source 0

# 스마트폰 IP Webcam (같은 Wi-Fi 필요)
python main.py --source http://192.168.0.25:8080/video
```

> IP Webcam 연결 : 안드로이드는 IP Webcam, iOS는 IP Camera 앱을 설치하고
> Start server를 누른 뒤 표시된 주소 뒤에 `/video`를 붙입니다.

테스트는 하드웨어와 모델 가중치 없이 돕니다 (웹 코드 검증에는 node 가 필요합니다).

```bash
pytest tests/ -v
```

지상/기체 분리 실행 (자율비행 구성)

```bash
# 기체 (Pi) : 카메라 스트리밍
python scripts/stream_camera.py --source csi --width 1280 --height 720

# 기체 (Pi) : 판단·구동 에이전트 (실내)
python shepherdron_pi.py --fc /dev/ttyAMA0 --ground <노트북-IP> \
       --indoor --ceiling 4.22 --altitude 2.5

# 지상 (노트북) : YOLO 전담
python shepherdron_ground.py --source http://<pi-ip>:8000/stream.mjpg --pi <pi-ip> \
       --calibration calibration/ground_plane.json
```

하드웨어 없이 전체 연동을 확인하려면

```bash
python shepherdron_pi.py --fc udp:127.0.0.1:14550 --dry-run --ground 127.0.0.1 --payload sim &
python shepherdron_ground.py --source 0 --pi 127.0.0.1
```

예비 영상 경로 (인터넷 송출 대신 노트북이 중계)

```bash
./.venv/bin/python scripts/serve_web.py                    # 폰의 화면 중계(MJPEG)를 찾아 8080 으로
./.venv/bin/python scripts/serve_web.py --t10              # T10 을 노트북 USB 에 직접
./.venv/bin/python scripts/serve_web.py --t10 --actuator   # 구동부 버튼까지 (http://localhost:8081)
```

---

시스템 구성 (자율비행 설계)

```
  지상 노트북                              기체
 ┌──────────────────────┐             ┌──────────────────────────────┐
 │ YOLOv8n + ByteTrack  │◀── MJPEG ───│ Camera 3 Wide (45도 하향)      │
 │ 원근보정 밀집도          │             │                              │
 │ 과밀집 판정             │─── 관측 ───▶ │ Raspberry Pi 4               │
 └──────────────────────┘    UDP      │   픽셀→미터, 임무 상태기계         │
   "무엇을 보았는가" 만 전달                │              │ MAVLink2      │
   비행 명령은 보내지 않음                  │   KoA H743 ──┘ 비행           │
                                       │              │               │
                                       │   페이로드 전개 + LED + 음성      │
                                       └──────────────────────────────┘
```

링크가 끊겨도 기체는 마지막 타겟까지 간 뒤 타임아웃으로 안전 복귀합니다.
상세는 [ARCHITECTURE.md](ARCHITECTURE.md)

| 항목 | 사양 |
|---|---|
| 기체 | F450 쿼드 X · AIR2213 KV1000 ×4 · MF9545 접이식 프로펠러 |
| 전원 | 4S 14.8 V 2800 mAh · AUW 1,463 g · T/W 3.37:1 · 체공 11.5분 |
| 제어 | KoA H743 (ArduCopter 4.x) + Raspberry Pi 4 2GB |
| 인지 | Camera Module 3 Wide (102° H, 45도 하향) · 지상 노트북에서 YOLOv8n |

---

구조

```text
shepherdron/
├── vision/
│   ├── detector.py          YOLOv8n + ByteTrack 인물 검출/추적
│   ├── density_analyzer.py  그리드 분할, 원근 보정 persons/m² 판정
│   ├── density_field.py     KDE 밀집도 장, ROI 면적·등급 (격자 한계 보완)
│   ├── tactical.py          발목점 → 바닥 좌표 투영, 유도 방향 산출
│   ├── geometry.py          지상 평면 호모그래피, 픽셀→미터 변환
│   ├── stability.py         경보 히스테리시스, 인원수·타겟 평활
│   ├── pipeline.py          위 전부를 묶는 CrowdPipeline
│   ├── camera.py            CSI(Picamera2) / USB / IP 스트림 백엔드
│   ├── presentation.py      발표·관제 화면 렌더러
│   ├── failover.py          라이브 끊김 시 녹화본 자동 전환
│   ├── text_painter.py      한글·고정폭 텍스트 합성
│   └── stream_handler.py    저지연 멀티스레드 스트림 수신기
├── hardware/
│   ├── payload.py           전개 구조물 추상화 (기구 방식 무관)
│   ├── actuator_ssh.py      노트북 버튼 → Pi 구동부 (끊기면 스스로 정지)
│   └── skydroid_t10.py      T10 USB 영상 수신
├── live/                    지상 중계 서버 부품 (예비 영상 경로)
├── flight/
│   ├── geodesy.py           기체 기준 오프셋 ↔ 위경도, 반경 제한
│   ├── mavlink_controller.py Pixhawk 연결, 모드 전환, 안전 가드
│   ├── mission.py           유도 임무 상태기계
│   ├── virtual_drone.py     가상 기체 — 같은 임무 로직을 하드웨어 없이
│   └── sitl_demo.py         SITL 전 구간 실행기
├── link/
│   ├── protocol.py          VisionReport / TelemetryReport
│   ├── udp.py               UDP 송수신, 신선도·순서 판별
│   └── bridge.py            픽셀 보고 → 미터 타겟 (기체 고도 사용)
├── scripts/
│   ├── stream_camera.py     기체 카메라 MJPEG 스트리밍
│   ├── calibrate_ground.py  지상 평면 캘리브레이션 (클릭 4점)
│   ├── export_ncnn.py       라즈베리파이용 NCNN 내보내기
│   ├── act.py               액추에이터 수동 조작 (Pi)
│   ├── serve_web.py         지상 중계 서버 · 구동부 화면
│   ├── run_sitl.sh          ArduPilot SITL 기동
│   └── run_pi.sh            Pi 온보드 실행기
├── tests/                   pytest : 가중치 없이 로직 검증
├── shepherdron_ground.py    지상국 : YOLO 전담
├── shepherdron_pi.py        기체 에이전트 : 판단·구동 전담
├── main.py                  단일 기기 실행기 (개발·튜닝용)
├── demo_presentation.py     발표용 시연기 (라이브 / PPT용 mp4 출력)
├── docs/                    웹 관제 화면 (GitHub Pages)
│   ├── broadcast.js         드론 방송 수신 · 재접속
│   ├── detector.js          머리 검출 (onnxruntime-web)
│   ├── tracker.js           추적 · 오검출 거르기
│   ├── vision.js            밀집도·간격 등급·전술 로직
│   ├── recorder.js          녹화 · CSV
│   └── app.js               화면 · 조작
├── generate_manual.py       조립 설명서 도면 생성기
└── config.py                설정 (.env 로 덮어쓰기)
```

---

협업 규칙

1. 브랜치 : `feat/<파트>-<작업>` 형식. 예: `feat/nav-mavlink-goto`
2. 이슈 : 작업 시작 전 GitHub Issue를 만들고 자신에게 할당.
3. PR : 본문에 `Resolves #<이슈번호>`를 적으면 머지 시 이슈가 자동으로 클로징.
4. 테스트 : 푸시 전 `pytest tests/`가 통과하는지 확인합니다. CI가 모든 PR에서 다시 테스트
5. main 직접 푸시 금지 -> 반드시 PR로 배포.

| 파트 | 라벨 | 담당 영역 |
|---|---|---|
| 비전 | `part:vision` | YOLO 검출·추적, 밀집도, 캘리브레이션 |
| 항법 | `part:nav` | MAVLink, 비행 제어, SITL |
| 하드웨어 | `part:hardware` | 배선, 액추에이터, LED/오디오 |
| 문서 | `part:docs` | 문서, 발표자료, 시연 |
