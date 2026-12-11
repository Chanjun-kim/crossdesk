# Crossdesk

Claude Cowork에서 요청하면 연결된 ChatGPT Work 채팅이 자동으로 작업하고, 답이 원래 Cowork 턴으로 돌아옵니다. 반대로 Work에서 보낸 요청은 Cowork에서 다음 메시지를 보낼 때 이어집니다. [English guide](cloudflare-worker/README.md)

## 설치하기

AI의 안내를 받으려면 새 채팅에 아래 문구를 보내세요.

```text
https://github.com/Chanjun-kim/crossdesk 의 README를 보고 설치를 한 단계씩 안내해줘. 이미 설정한 단계는 건너뛰고, 우선 설명만 해줘. 비밀키와 연결 주소는 내가 설정 화면에 직접 입력할게.
```

**시작하기 전에** ChatGPT 웹의 **Plugins → +**에 **Add custom MCP server**가 있고, Claude의 **Customize → Connectors → + Add**에 **Add custom connector**가 있는지 확인하세요. 메뉴가 보이지 않으면 먼저 해당 앱에서 내 계정의 커넥터 추가 권한을 확인하세요. Work에서 요청을 자동으로 받으려면 자동화 생성 권한도 필요합니다.

이미 두 앱에 내 Crossdesk를 등록했다면 **4단계**로, 내 서버의 비공개 연결 주소가 있다면 **3단계**로 가세요.

### 1. 내 서버의 비밀키 만들기

비밀키는 두 앱이 내 서버에 접속할 때 쓸 비밀번호예요. 처음에 한 번 만들어 **같은 키**를 양쪽에 씁니다.

1. Windows와 Mac 모두 [Bitwarden 비밀번호 생성기](https://bitwarden.com/password-generator/)를 **새 탭**에서 여세요. **Password**를 선택하고 **Characters**를 `48`로 맞추세요.
2. **A-Z**, **a-z**, **0-9**를 켜고 특수문자 옵션을 끄세요. **Copy password**를 누르세요.
3. 사용하는 비밀번호 관리자에 로그인 항목을 하나 만드세요. 브라우저나 기기에 내장된 암호 관리자도 괜찮아요. 이름은 `Crossdesk`로 정하고 **비밀번호** 칸에 붙여넣어 저장하세요. 잠시 뒤 Cloudflare와 두 앱에서 이 값을 다시 복사해 씁니다. [Bitwarden에 항목 저장하는 법](https://bitwarden.com/help/managing-items/)

<details>
<summary>Mac 터미널에서 한 줄로 만들기</summary>

위 생성기 대신 Mac의 **터미널**을 열고 다음 줄을 붙여넣은 뒤 Return을 누르세요.

```sh
openssl rand -hex 24 | tr -d '\n' | pbcopy
```

화면에 아무것도 뜨지 않아도 키는 복사돼 있어요. 비밀번호 관리자의 `Crossdesk` 항목에 ⌘V로 붙여넣고 저장하세요.

</details>

### 2. Cloudflare에 내 서버 만들기

아래 버튼으로 두 앱 사이에서 요청과 답장을 전달할 작은 서버(**Worker**)를 본인 Cloudflare 계정에 만듭니다. 컴퓨터를 꺼도 서버는 계속 실행돼요.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Chanjun-kim/crossdesk/tree/main/cloudflare-worker)

1. Cloudflare에 로그인하고 GitHub 또는 GitLab을 연결하세요. 설치 화면이 본인 계정에 Crossdesk 코드 사본을 만들고 그 코드로 서버를 실행합니다.
2. 새 Worker 이름을 정하세요. **`BRIDGE_TOKEN`** 입력칸에 **1단계에서 저장한 48자 키**를 붙여넣고 **Deploy**를 누르세요.
3. 키 입력칸이 없었다면 배포가 끝난 뒤 **Workers & Pages → 방금 만든 Worker → Settings → Variables and Secrets → Add**로 가세요. **Type**은 `Secret`, **Variable name**은 `BRIDGE_TOKEN`, **Value**는 저장한 48자 키로 입력하고 **Deploy**를 누르세요.
4. 같은 Worker의 **Settings → Domains & Routes**에서 `.workers.dev`로 끝나는 주소를 확인하세요. 이 기본 주소만 열었을 때 **Not Found**가 보이면 다음 단계로 가세요. **BRIDGE_TOKEN secret is not configured or invalid**가 보이면 위의 **Variables and Secrets**에서 키의 이름과 값을 다시 설정하세요.

위 버튼으로 설치했다면 바로 **3단계**로 가세요. **터미널로 배포할 때는** 이 저장소에 포함된 Wrangler를 사용하세요. Cloudflare의 새 CLI인 `cf`로 전환하는 건 선택 사항이에요. [Wrangler 배포와 `cf` 전환 안내(영문)](cloudflare-worker/README.md#wrangler-and-the-cloudflare-cli)

### 3. 같은 연결 주소를 두 앱에 등록하기

각 앱의 **커넥터 주소 입력칸**에서 바로 완성하세요. 먼저 `https://`로 시작하는 내 서버 주소를 붙여넣고, 끝에 슬래시가 있으면 지우세요. 이어서 `/mcp/`를 입력하고 **비밀번호 관리자에서 복사한 48자 키**를 공백 없이 붙여넣으세요. 완성한 주소에는 비밀키가 들어 있어요. 이미 내 비공개 연결 주소가 있으면 그대로 쓰고, 한쪽 앱에 이미 등록했다면 나머지 앱에만 추가하세요.

- **ChatGPT 웹**에서 **Plugins → + → Add custom MCP server**를 여세요. 이름은 `Crossdesk`, **Connection**에는 완성한 주소, 인증은 **None**을 선택하세요. 안내를 확인한 뒤 **Create as a plugin**을 누르고 **Install**이 보이면 설치하세요. [ChatGPT 연결 안내](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
- **Claude**에서 **Customize → Connectors → + Add → Add custom connector**를 여세요. 이름은 `Crossdesk`, 서버 주소는 위와 동일하게 입력하고 **No sign-in**으로 추가하세요. 사용할 Cowork 채팅의 **+ → Connectors**에서 Crossdesk를 켜세요. [Claude 연결 안내](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

### 4. 두 채팅을 짝짓고 첫 답장 받기

1. **Cowork**에서 **“Crossdesk로 GPT랑 연결할 코드 줘”**라고 하세요. 여기서 받는 짧은 코드는 두 채팅을 짝짓는 용도예요. 설치 때 만든 48자 키는 채팅에 붙여넣지 마세요.
2. 연결할 **Work 채팅**에서 `@Crossdesk`를 선택하고 Cowork가 준 연결 문구를 보내세요. **Cowork**에 **“Work가 구독했어?”**라고 물어보세요. **“Work가 구독하고 있습니다”**라는 답이 오면 준비된 거예요. 합류만 됐다고 하면 같은 **Work 채팅**에 **“이 연결에서 Cowork 요청을 자동으로 받아줘”**라고 하세요.
3. **Cowork**에서 **“GPT에게 47 × 13을 계산하고 답에 ‘단풍 연필’을 붙여 달라고 해줘”**라고 하세요. **연결한 Work 채팅**에 이 요청이 자동 실행된 기록이 보이고, **방금 요청한 Cowork 턴**에 **611**과 **단풍 연필**이 돌아오면 설치가 끝났습니다.

두 채팅은 마지막으로 Crossdesk를 사용한 뒤 **30일** 동안 연결돼요. 그 안에 작업을 보내거나 연결 상태를 확인하면 그때부터 다시 30일이에요. 30일 내내 사용하지 않았다면 같은 두 채팅에서 4단계의 새 코드로 다시 연결하세요.

### 파일도 주고받으려면 (선택)

텍스트 작업은 4단계까지면 됩니다. **Google Drive 없이 DOCX 원본과 수정본을 주고받으려면** 내 Cloudflare 계정의 임시 파일 저장소(R2)를 켤 수 있어요. 이 경로는 실험 단계예요. 두 앱의 파일 실행 환경에서 내 Worker 주소로 다운로드와 업로드가 모두 가능해야 합니다.

1. **Cloudflare → R2 Object Storage**에서 R2를 활성화하고 Crossdesk 전용 버킷을 하나 만드세요. 파일을 담는 공간이에요. 공개 액세스는 꺼 두세요. 무료 제공량을 넘으면 이 계정에 요금이 부과됩니다. [R2 시작 안내](https://developers.cloudflare.com/r2/get-started/)
2. 버킷의 **Settings → Object lifecycle rules**에서 접두사 `crossdesk-files/`에 **1일 뒤 객체 삭제** 규칙을 추가하세요. Worker는 파일 링크를 1시간 뒤 만료시키고 파일을 삭제합니다. 이 규칙은 Worker를 끈 경우에도 저장소에서 정리하기 위한 예비 수단이에요. [수명 주기 설정](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)
3. 내 배포용 코드의 [Worker 설정](cloudflare-worker/wrangler.jsonc)에서 `"r2_buckets"` 줄 앞의 `//`를 지우고 `bucket_name`에 방금 만든 버킷 이름을 넣은 뒤 다시 배포하세요. 연결 이름 `FILES`는 그대로 둡니다. 기존 채팅에서 새 파일 도구가 보이지 않으면 커넥터의 도구 목록을 새로고침하세요.
4. [가상 DOCX](examples/inventory-review.docx)를 Cowork에 첨부하고 **“GPT랑 이 문서 표의 Draft를 Reviewed로 고쳐줘. 메모는 유지해줘”**라고 요청하세요. 원래 Cowork 채팅에서 받은 수정본을 열어 표와 메모를 확인하세요. 파일 실행 환경의 네트워크 접근이 차단되면 해당 단계에서 멈춥니다.

파일당 최대 4 MiB예요. 원본과 수정본은 각각 저장됩니다. 다운로드 링크를 가진 사람은 만료 전까지 파일을 받을 수 있으니 공유 범위를 지켜주세요. 보관하려는 수정본은 만료 전에 내려받으세요. 서버 비밀키를 교체하면 기존 파일 링크는 바로 만료돼요. 이미 두 앱 모두 열 수 있는 비공개 Drive 파일은 기존 링크로도 협업할 수 있어요.

[데이터 보관과 비용](cloudflare-worker/README.md#data-and-access) · [Apache-2.0](LICENSE)
