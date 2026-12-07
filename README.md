# Crossdesk

Crossdesk lets a Claude Cowork chat ask a paired ChatGPT Work chat to do a task and bring the reply back into the same Cowork turn. Each person hosts their own bridge on Cloudflare. [English setup and architecture](cloudflare-worker/README.md)

Cowork에 문서를 첨부하고 **“지피티랑 이 파일 같이 검토해줘”**라고 말하면, Work가 수정본을 만들고 Cowork가 그 수정본을 열어 검토합니다. 두 앱이 같은 비공개 파일을 읽고 수정본을 저장할 수 있어야 합니다. 텍스트만 주고받을 때는 Drive 연결이 필요 없습니다.

| 시작하는 곳 | 상대 채팅에서 일어나는 일 |
| --- | --- |
| Cowork → Work | 해당 Work 채팅이 이벤트를 구독하면 요청이 자동 실행됩니다. Cowork가 대기 중에 답을 받으면 요청했던 턴에 표시합니다. |
| Work → Cowork | Work가 요청을 저장하고 이어갈 문구를 줍니다. 연결된 Cowork 채팅에 그 문구를 보내면 작업이 시작됩니다. |

## 내 계정에 설치하기

1. 비밀번호 관리자에서 영문 대소문자·숫자로 무작위 48자 비밀키를 하나 만들고 보관하세요. 아래 버튼으로 **본인 Cloudflare 계정**에 Worker를 배포할 때 `BRIDGE_TOKEN`에 이 값을 입력합니다. Cloudflare가 표시한 `workers.dev` 주소를 복사하세요. 개인 도메인, VM, 켜 둔 컴퓨터 없이 동작합니다. [CLI 배포와 설치 점검](cloudflare-worker/README.md)
2. 배포 주소 뒤에 `/mcp/<BRIDGE_TOKEN>`을 붙이고 자리표시자를 방금 저장한 값으로 바꾸세요. 완성한 주소는 비밀번호처럼 취급하고 두 앱의 커넥터 설정에만 입력하세요.
3. **ChatGPT** 웹에서 **Plugins → + → Add custom MCP server**를 열어 이름을 `Crossdesk`로 지정합니다. HTTPS 주소를 입력하고 인증은 None으로 설정한 뒤 도구를 확인합니다. 본인만 접근할 수 있는 범위에서 사용하세요. Work 자동 실행에는 해당 계정의 MCP Events와 자동화 생성 권한도 필요합니다. [ChatGPT 커넥터 설정](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
4. **Claude**에서 개인 커넥터 `Crossdesk`를 추가하고 같은 주소를 입력합니다. Cowork에서 쓸 역할 지침은 개인 스킬로 올리고 활성화하세요. ZIP을 요구하는 화면에서는 아래 명령으로 만든 파일을 업로드하면 됩니다. 커넥터를 조직 전체에 공개하면 같은 주소와 연결 코드를 가진 사람이 채팅 역할을 복구할 수 있습니다. 개인 접근으로 제한할 수 있는 계정에만 설치하세요. [Cowork 스킬 원본](plugins/chat-bridge-cowork/skills/chat-bridge-cowork/SKILL.md) · [Claude 커넥터 설정](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
5. **문서를 주고받으려면** 두 앱에서 각자 Google Drive를 연결하세요. 양쪽에서 같은 비공개 원본을 열 수 있고 수정본을 저장할 수 있어야 합니다. 첨부한 파일은 Cowork가 내려받아 원본과 대조할 수 있어야 합니다.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Chanjun-kim/crossdesk/tree/main/cloudflare-worker)

Cowork 스킬 ZIP 만들기 (Git이 설치된 터미널에서 실행)

```sh
git clone https://github.com/Chanjun-kim/crossdesk.git
cd crossdesk
git archive --format=zip --output=../chat-bridge-cowork.zip HEAD:plugins/chat-bridge-cowork/skills
```

## 첫 왕복 확인하기

1. Cowork에서 **“GPT랑 연결할 코드 줘”**라고 하세요. 사용할 Work 채팅으로 가서 Cowork가 준 연결 문구를 한 번 보내세요.
2. Cowork에서 **“Work가 구독했어?”**라고 확인하세요. **“Work가 구독하고 있습니다.”**가 자동 실행 준비 신호입니다. 합류만 확인되면 Work 채팅에 이 연결의 자동 구독을 요청하세요.
3. Cowork에서 **“지피티에게 47 × 13을 계산해 달라고 하고 답을 가져와”**라고 하세요. 기대 결과는 Work가 계산한 **611**이 원래 Cowork 턴으로 돌아오는 것입니다. 파일 작업은 최대 15분까지 대기할 수 있습니다. 턴이 먼저 끝나면 같은 채팅에서 **“아까 요청한 결과 확인해줘”**라고 하세요.
4. 문서까지 시험하려면 아래 가상 DOCX를 내려받아 Cowork에 첨부하고 **“지피티랑 이 재고표 같이 검토해줘. Review status를 Draft에서 Reviewed로 바꾸고, 표와 주석이 보존됐는지 확인해줘”**라고 하세요. 원본은 Draft, 비공개 수정본 하나는 Reviewed이고 두 파일의 표와 주석이 일치하면 성공입니다. 두 시안을 원하면 **“각자 수정본을 만들어 비교해줘”**라고 요청하세요. [가상 DOCX 다운로드](https://raw.githubusercontent.com/Chanjun-kim/crossdesk/main/examples/inventory-review.docx)

## 데이터와 비용

Cloudflare는 요청과 답장 본문, 파일을 가리키는 링크, 연결·구독 정보를 처리합니다. 기본 설정에서 본문은 최대 1시간, 상대가 읽으면 남은 시간과 15분 중 짧은 기간 동안 다시 읽을 수 있습니다. 파일 원본과 수정본은 사용자의 Drive에 있고, 각 앱의 채팅 기록과 Drive 파일에는 각 서비스의 보존 정책이 적용됩니다. 인프라 사용량과 요금은 설치자의 Cloudflare 계정에 귀속됩니다. [보관·복구 설정](cloudflare-worker/README.md#data-and-access) · [Cloudflare 요금](https://developers.cloudflare.com/durable-objects/platform/pricing/)

[Apache License 2.0](LICENSE)
