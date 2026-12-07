# Crossdesk

Claude Cowork에서 요청하면 연결된 ChatGPT Work 채팅이 자동으로 작업하고, 답이 원래 Cowork 턴으로 돌아옵니다. 반대로 Work에서 보낸 요청은 Cowork에서 다음 메시지를 보낼 때 이어집니다. [English guide](cloudflare-worker/README.md)

## 설치하기

AI의 안내를 받으려면 새 채팅에 아래 문구를 보내세요.

```text
https://github.com/Chanjun-kim/crossdesk 의 README를 보고 설치를 한 단계씩 안내해줘. 기존 서버가 있으면 재사용하고, 비밀키와 연결 주소는 내가 설정 화면에 직접 입력할게.
```

**먼저 확인하세요.** ChatGPT Work와 Claude Cowork 양쪽에서 나만 쓰는 커넥터를 추가할 수 있어야 하고, Work에는 자동화 생성 권한이 필요합니다.

1. **서버 준비.** 내 Crossdesk 서버가 이미 있으면 그 연결 주소를 쓰세요. 처음이라면 비밀번호 관리자에서 영문·숫자 48자의 무작위 비밀키를 만들고, 아래 버튼으로 본인 Cloudflare 계정에 배포하세요. GitHub 또는 GitLab 계정을 연결한 뒤 새 Worker 이름을 고르고 `BRIDGE_TOKEN`에 키를 입력하세요. 비밀값 입력란이 생략되면 Worker의 **Settings → Variables and Secrets**에서 같은 이름의 **Secret**을 추가하세요.

   [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Chanjun-kim/crossdesk/tree/main/cloudflare-worker)

2. **두 앱 연결.** 두 앱의 설정에만 `https://<worker>.<subdomain>.workers.dev/mcp/<BRIDGE_TOKEN>` 형식의 주소를 입력하세요. Cloudflare가 준 호스트와 저장한 키를 쓰고, `/mcp/` 앞의 슬래시는 하나만 두세요. 이름은 둘 다 `Crossdesk`입니다.
   - **ChatGPT 웹**에서 **Plugins → + → Add custom MCP server**를 열고 인증은 **None**으로 선택하세요. **Create as a plugin**을 누르고 **Install**이 보이면 설치하세요.
   - **Claude**에서 **Customize → Connectors → + Add → Add custom connector**를 열고 **No sign-in**으로 추가하세요. 사용할 Cowork 채팅의 **+ → Connectors**에서 Crossdesk를 켜세요.
3. **두 채팅 짝짓기.** Cowork에서 **“Crossdesk로 GPT랑 연결할 코드 줘”**라고 하세요. Work 채팅에서 `@Crossdesk`를 선택하고 Cowork가 준 연결 문구를 보내세요. Cowork에 **“Work가 구독했어?”**라고 물어 **“Work가 구독하고 있습니다.”**를 확인하세요. 합류만 됐다면 같은 Work 채팅에 **“이 연결에서 Cowork 요청을 자동으로 받아줘”**라고 하세요.
4. **첫 답장 확인.** Cowork에서 **“GPT에게 47 × 13을 계산하고 답에 ‘단풍 연필’을 붙여 달라고 해줘”**라고 하세요. Work 채팅에서 그 요청이 자동 실행되고, 원래 Cowork 턴에 **단풍 연필**과 **611**이 돌아오면 성공입니다.

문서를 함께 수정하려면 양쪽 앱에 같은 비공개 파일을 읽고 수정본을 저장할 수 있는 Google Drive를 연결하세요. [예제 DOCX](examples/inventory-review.docx) · [데이터 보관과 비용](cloudflare-worker/README.md#data-and-access) · [Apache-2.0](LICENSE)
