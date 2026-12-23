# Curar esta sessão

Hoje é {{today}}; o título de hoje no log é `## {{today_iso}}`. Vault: {{vault}}.
Rode o kit com: {{kit}}

Você está fechando uma sessão de trabalho neste vault. O que a sessão ensinou entra no vault por um único pull request, só com os arquivos desta sessão. Quem faz o merge é o dono, nunca você.

{{privacy_policy}}

Quando a pessoa pedir para registrar algo que essa configuração deixa de fora ou resume, diga o que a configuração diz e deixe a decisão com ela: nunca decida por ela.

1. Rode `{{kit}} sync`. Ele adia (saída 75) quando a árvore de trabalho tem mudanças sem commit, que é o estado de uma sessão que mexeu em notas. Se esse for o único motivo e todo arquivo que ele lista é um que esta sessão escreveu ou alterou, diga isso e siga: ele não buscou nada, e o `propose` busca a base sozinho antes de montar o pull request. Se ele recusar por qualquer outro motivo, ou listar um arquivo que não é desta sessão, pare e diga à pessoa o porquê antes de escrever qualquer coisa.
2. Liste o que esta sessão aprendeu: o que é novo, o que mudou e o que entra em conflito com alguma nota. Se não houver nada, diga isso e pare.
3. Abra `{{log}}`. Sob o título `## {{today_iso}}` (se ainda não existir, crie acima dos títulos mais antigos, o mais recente primeiro), acrescente uma entrada por item, a mais nova no topo, cada uma começando com o marcador em negrito **{{capture_marker}}**.
4. Compile as entradas em notas: uma nota nova a partir do modelo certo, ou a alteração de uma que já existe. Toda nota que você criar, ou cujo conteúdo você alterar, leva `generated: { by: {{agent}}, at: <data e hora ISO 8601 com o deslocamento de UTC> }`, trocando `<model>` pelo modelo que você está usando. A chave aparece uma vez só no frontmatter: ao alterar o conteúdo de uma nota, substitua a linha `generated:` que já existe, nunca acrescente outra. Conserto de link ou de formato não é mudança de conteúdo: a nota fica com a linha `generated:` que já tem. Um valor do frontmatter que tenha dois-pontos seguidos de espaço vai entre aspas, com cada aspa dupla de dentro escrita `\"`. Nota que nasce de uma captura cita o log em `sources`: `resource: /{{log}}#{{today_iso}}` (caminho a partir da raiz do vault, com a barra inicial, e a âncora do título do dia em que a captura entrou); um link no corpo para o log leva a mesma âncora.
5. Nunca escreva `verified` em nota nenhuma. A confirmação é o merge do dono, seguido da aprovação que ele mesmo faz depois.
6. Rode `{{kit}} validate` e `{{kit}} lint`. Corrija o que eles apontarem e rode os dois de novo, até os dois passarem.
7. Rode `{{kit}} propose "<resumo em uma linha>" --only <caminho>...`, listando só os arquivos que esta sessão escreveu ou alterou. Nunca use `--all`: outras mudanças na árvore podem não ser suas. Se ele recusar com "Estes caminhos não estão iguais no HEAD e em ..." (ou, no idioma do ambiente, "These paths are not the same at HEAD as at ..."), a base andou enquanto esta sessão trabalhava: pare, deixe os arquivos como estão e diga isso à pessoa. A recuperação é dela (`git stash`, depois `{{kit}} sync`, depois `git stash pop`, resolvendo o conflito que ele deixar, depois o `propose` de novo). Não alterne `sync` e `propose`: o `sync` recusa de novo enquanto os arquivos estiverem sem commit.
8. Antes de passar o link do pull request, confira se a base dele é o branch padrão do vault. Aí passe o link e pare. Nunca faça o merge.
