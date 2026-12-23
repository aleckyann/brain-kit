---
type: guide
title: Convenções
description: Como as notas deste vault são nomeadas, datadas, linkadas e organizadas, para que todo agente e toda pessoa as escrevam do mesmo jeito.
generated:
  by: process:brain-kit-init
  at: 2026-09-22T00:00:00+00:00
---

# Convenções

## Arquivos

- Nomes de arquivo em minúsculas, sem acento, com as palavras unidas por hífen: `ritmo-semanal.md`.
- Todo diretório tem um `index.md` com links para as notas de dentro dele. Um índice não leva frontmatter.
- Uma nota nova começa pelo modelo da sua coleção em [templates/](templates/index.md).

## Frontmatter

Toda nota começa com o frontmatter do OKF (o [index.md](index.md) da raiz diz qual versão do formato este vault usa):

- `type` (obrigatório): o que a nota é, como `person`, `project` ou `decision`.
- `title` e `description`: um nome e uma frase dizendo o que a nota guarda.
- `generated`: `by` (quem escreveu) e `at` (quando), uma data e hora ISO 8601 com o deslocamento de UTC, como `2026-01-31T09:00:00-03:00`.
- `stale_after` (opcional): quando a nota precisa ser conferida de novo, em data (`2026-07-31`, o começo desse dia em UTC) ou em data e hora com o deslocamento de UTC.

Um valor que tenha dois-pontos seguidos de espaço, ou que termine em dois-pontos, vai entre aspas, com cada aspa dupla de dentro escrita `\"`, como em `description: "Uma frase: o que a nota guarda"`: sem as aspas, o bloco inteiro não é YAML válido.

O `generated.at` só muda quando o conteúdo da nota muda, nunca por um conserto de formato ou de link: um `verified` anterior a ele deixa de contar.

Atores em `generated.by`: o dono é `human:` seguido do seu identificador; um agente é `brain-kit-curator/` seguido do seu modelo; uma execução agendada é `process:brain-kit-curate`; as notas que o `brain-kit init` criou levam `process:brain-kit-init`.

O estado de uma nota vai em `situacao` (uma decisão `aberta` ou `concluida`, um projeto `ativo` ou `arquivado`), nunca em `status`, que o formato reserva para o ciclo de vida da nota: `draft`, `stable` ou `deprecated`.

Uma nota aposentada fica onde estava, com `status: deprecated` e, quando outra nota a substitui, `superseded_by: /caminho/da/nota.md`. Uma nota movida deixa uma nota curta no caminho antigo, com `status: deprecated` e `superseded_by` apontando para o caminho novo. Um caminho no frontmatter começa com barra e é resolvido a partir da raiz do vault.

## Links

- Links são relativos à nota que os contém: `../pessoas/index.md`, `outra-nota.md`.
- Nunca comece um link do corpo com barra e nunca use um wikilink entre colchetes duplos.

## Tabelas

Os cabeçalhos das colunas de [pendencias/acompanhamentos.md](pendencias/acompanhamentos.md), [pendencias/promessas.md](pendencias/promessas.md) e [nucleo/ritmo-semanal.md](nucleo/ritmo-semanal.md) são uma interface entre o agente e a nota. Renomeie um cabeçalho na configuração e na nota ao mesmo tempo, ou não renomeie.

## O log

[memoria/log.md](memoria/log.md) tem um título por dia, o mais recente primeiro, e cada entrada começa com um marcador em negrito: **Captura**, **Promovido**, **Correção** ou **Criação**. Uma nota que nasce de uma captura cita o log em `sources` com a âncora do dia em que a captura entrou, `resource: /memoria/log.md#2026-05-22` (a data do título), e o link no corpo leva a mesma âncora: sem ela o ponteiro cai no arquivo inteiro.
