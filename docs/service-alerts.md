# CodexM 서버 오류 푸시

CodexM 웹이 실행되는 계정에서 별도 감시 프로세스를 실행하면 Paperbook과 LLM API의 운영 오류를 기존 관리자 푸시 기기로 받을 수 있습니다. 웹 서버나 감시 대상 앱의 재시작 없이 설치할 수 있습니다.

공용 MongoDB의 `errors.events`에서 서버의 미처리 예외, HTTP 5xx, 추론·백그라운드 작업 및 웹훅의 주요 실패, MongoDB 연결 오류를 읽습니다. 동일 서비스의 같은 유형은 15분마다 한 번 보냅니다. 사용자 요청 거절, 안전 정책·입력 한도 오류, 브라우저 오류와 경고는 DB에서 확인할 수 있습니다. 감시 시작 이전 기록은 발송 대상에서 제외합니다.

공개 URL과 오류 DB를 20초 간격으로 점검합니다. 공개 URL은 세 번 연속 실패하면 알립니다. 공용 오류 DB는 일시적인 연결 오류를 한 번 재시도하고, 연속 실패가 2분 이상 이어지면 장애당 한 번 알립니다. DB 장애를 알린 뒤에는 세 번 연속 조회에 성공하면 다음 장애 감지를 시작합니다. DB 조회 실패와 복구 시각은 감시 로그에서 확인할 수 있습니다.

## 실행

`web` 디렉터리에서 `npm ci`와 `npm run build:service-alerts`를 실행합니다. 빌드 결과와 `package.json` 및 `package-lock.json`을 같은 런타임 디렉터리에 둡니다. 런타임 의존성은 그 디렉터리에서 `npm ci --omit=dev`로 설치합니다.

권한 `0600`의 설정 파일에 다음 필드를 넣습니다.

| 필드 | 값 |
| --- | --- |
| `codexmBinary` | 현재 설치된 CodexM 명령의 절대 경로 |
| `dbUriFile` | `errors.events` 조회 계정의 Mongo URI가 들어 있는 권한 `0600` 파일의 절대 경로 |
| `stateDir` | 감시 상태를 보관할 전용 디렉터리의 절대 경로 |
| `paperbookUrl` | Paperbook 공개 페이지의 HTTPS URL |
| `llmapiHealthUrl` | LLM API의 공개 HTTPS `/health` URL |

`node scripts/service-alerts.js check /absolute/config.json`으로 운영 URL·DB 연결·등록 기기 수를 확인합니다. 발송 시점의 `codexm web status`에서 현재 웹 주소와 상태를 확인합니다. 웹 주소가 바뀌면 현재 주소에서 알림을 다시 등록해야 합니다. `test` 모드는 등록된 기기에 테스트 푸시를 한 번 보냅니다.

`serve` 모드로 실행할 때는 단일 launchd 또는 systemd 서비스가 상태 디렉터리를 관리합니다. 푸시를 누르면 CodexM 웹이 열립니다. 알림 본문에는 원문 오류나 요청 내용을 넣지 않습니다.

## macOS 전원 분리 알림

같은 빌드의 `node scripts/power-alerts.js serve /absolute/path/to/codexm`을 별도 사용자 LaunchAgent로 실행합니다. 서버 오류 감시나 MongoDB 설정이 필요하지 않습니다. `serve` 대신 `check`를 사용하면 발송 없이 현재 전원과 등록 기기 수를 확인합니다.

로그인 후 `pmset -g pslog`로 전원 변화를 감지하고 1분마다 상태를 다시 확인합니다. 외부 전원에서 배터리로 바뀌면 소유자 기기에 알립니다. 배터리에서 시작하거나 전원을 다시 연결하면 알림을 보내지 않습니다. 발송이 실패하면 약 15분간 재시도하며 전원이 돌아오면 대기 중인 재시도를 취소합니다.
