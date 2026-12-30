# Hub

Hub pessoal de mídia: um jornal/feed de novidades de jogos, animes, filmes e
séries, com backlog ("Acompanhando"), recomendações em deck ("Para você"),
uma aba "Hoje" com o que do feed acontece hoje de fato, perfil de gosto
montado num catálogo de boas-vindas estilo streaming, títulos colecionáveis
de gato por trilha e temas de fundo em onda de seda.

Regras de produto que moram no servidor (não só na interface):

- **Teto de 50 recomendações pendentes** no "Para você": publicar acima do
  teto é recusado; espaço só libera quando o usuário responde
  Quero / Já vi / Não (reação de coração sozinha não libera vaga), e
  desfazer uma decisão também não passa do teto.
- **Sem recomendações repetidas**: a publicação compara o título
  normalizado (sem acentos nem pontuação, sufixos de edição como
  "Ultimate Edition" tratados como o mesmo título) contra a pilha
  pendente, o histórico respondido, a lista de evitar e o Acompanhando.
- Cartão de feed expira em 24h: curtido/interagido vai pro histórico, sem
  interação some sem deixar sinal, "não gostei" some mas o sinal fica.
- "Hoje" é um recorte do feed: só cartões cujo acontecimento é hoje
  (fuso `America/Sao_Paulo` por padrão, configurável em `APP_TIME_ZONE`), fora os marcados "não gostei".
- Notas no Acompanhando alimentam o feed (compromisso com data vira aviso
  antes e cartão no dia) e o contexto das recomendações.

## O que NÃO está neste repositório

Nenhum dado pessoal: sem banco de dados, sem base de gosto, sem backlog,
sem recomendações, sem feed, sem notas, sem histórico e sem perfil de
ninguém. O app **sobe vazio**: a ação `seedInitial` só garante um perfil
inicial genérico, e o conteúdo nasce do onboarding e do uso.

O catálogo de boas-vindas em `client/src/App.tsx` (`CATALOG`) traz
**títulos fictícios de exemplo**, sem capas embutidas — troque pelos títulos
reais (e artes) que fizerem sentido pra você. A única arte embutida é o gato
tigrado usado como mascote/avatar. Este export não traz licença definida;
escolha uma antes de aceitar contribuições.

## Arquitetura

TypeScript de ponta a ponta, com Bun como runtime/bundler:

```
.
├── client/
│   ├── index.html          # página (pt-BR, tema escuro)
│   ├── build.mjs           # bundle do cliente via SDK
│   └── src/
│       ├── App.tsx         # interface inteira (Feed/Hoje/Acompanhando/Para você)
│       ├── api.ts          # cliente RPC tipado das ações do servidor
│       ├── main.tsx        # bootstrap React + React Query
│       ├── theme.css       # visual (onda de seda, temas, palco)
│       └── assets/         # mascote/avatar (gato tigrado)
├── server/
│   └── src/
│       ├── actions.ts      # todas as ações (leitura, escrita, regras)
│       └── schema.ts       # esquema Drizzle (SQLite)
├── drizzle/                # migrações SQL + journal
├── space.json              # metadados do runtime Muse (nome, entrada)
├── package.json            # dependências e scripts
└── bun.lock                # lockfile
```

- **Frontend**: React 19 + TanStack Query. A interface chama ações tipadas
  do servidor (`client/src/api.ts`); os tipos vêm direto de
  `server/src/actions.ts`, sem codegen.
- **Servidor**: ações declaradas com `defineAction` e validadas com Zod.
  É nelas que vivem as regras (teto de 50, dedupe, expiração, Hoje).
- **Dados**: Drizzle ORM sobre SQLite; tabelas de perfil, perfil de gosto,
  cartões de feed, backlog, recomendações, avisos, lembretes, interesses
  manuais e lista de evitar. Capas baixadas de URL ficam em armazenamento
  de blobs, fora do banco (só a chave é persistida).

## Dependência do runtime Muse (importante)

Este código nasceu como um **artefato web do Muse** e, do jeito que está,
**não roda standalone fora desse runtime**. A dependência é o pacote
`@hatch/space-sdk`, que no ambiente original vem de um tarball local do
runtime. Neste export, `package.json`/`bun.lock` apontam para
`./vendor/space-sdk.tgz` — um placeholder: o tarball **não** está incluído
(e está no `.gitignore`). Sem fornecer um SDK equivalente nesse caminho,
`bun install` não completa.

O que o runtime fornece e o código usa:

- `defineAction`, `z`, `Ctx`, `ActionsModule` (`@hatch/space-sdk`) —
  declaração e validação das ações;
- `ctx.db` — acesso Drizzle ao SQLite gerenciado, com as migrações de
  `drizzle/` aplicadas pelo runtime;
- `ctx.blobs` — armazenamento das capas (`put`/`getUrl`);
- `ctx.invalidateQueries` — invalidação das queries do cliente após escrita;
- `createActionClient`, `spaceQueryClient`, `actionFields`
  (`@hatch/space-sdk/client` e `/fields`) — RPC tipado e limites de
  formulário derivados do esquema;
- `buildClient` (`@hatch/space-sdk/build`) — bundle de produção do cliente;
- o servidor que expõe as ações em `./actions`, serve
  `client/dist/index.html` (ver `space.json`), aplica as migrações e cuida
  de autenticação/sessão e das áreas seguras no aparelho.

### Para rodar standalone, seria preciso adaptar

1. Substituir `@hatch/space-sdk` por uma camada própria: um servidor HTTP
   (ex.: Bun/Hono/Fastify) expondo as ações, com validação Zod equivalente.
2. Ligar `ctx.db` a um SQLite real (ex.: `bun:sqlite` + Drizzle) e rodar as
   migrações de `drizzle/` na subida.
3. Implementar `ctx.blobs` sobre disco ou storage de objetos e servir as
   capas por URL.
4. Trocar `createActionClient`/`spaceQueryClient`/`actionFields` por um
   cliente HTTP tipado comum e um `QueryClient` próprio.
5. Trocar `client/build.mjs` por um bundler comum (Vite ou `Bun.build`
   direto) e servir o resultado.
6. Adicionar autenticação própria se for expor além da máquina local — hoje
   quem autentica é o runtime.

Nada disso foi feito neste export: ele é o código-fonte fiel do Hub como ele
roda no Muse, com os dados pessoais removidos (ver abaixo).

## Como rodar (dentro do runtime Muse)

Pré-requisito: Bun (o `package.json` fixa `bun@1.3.10` como gerenciador) e o
tarball do SDK em `vendor/space-sdk.tgz`, fornecido pelo runtime.

```bash
bun install          # instala dependências (precisa do SDK em vendor/)
bun run typecheck    # tsc no cliente e no servidor
bun run build        # build:server + build:client
```

Não há script `dev`/`start`: quem serve o app (ações, banco, blobs, página)
é o runtime Muse, a partir de `space.json`. Os scripts de build geram
`server/dist/actions.js` e `client/dist/` no formato que o runtime espera —
o build do cliente é disparado pelo próprio runtime (o SDK recusa build
manual fora dele).

## Variáveis de ambiente e segredos

O código atual **não usa nenhuma variável de ambiente nem segredo** — não há
`.env` para preencher. Numa adaptação standalone, a camada nova
provavelmente pediria nomes como `DATABASE_URL` e `PORT` (só exemplos de
nomes; nada disso existe hoje). Tokens de publicação (ex.: GitHub) ficam
fora do repositório, sempre.

## Diferenças deste export para o Hub ao vivo

Para não publicar dados pessoais, este export generaliza alguns pontos em
relação ao código que roda no Muse — comportamento e regras são os mesmos:

- `seedInitial` não semeia conteúdo (o original semeava cartões, backlog,
  recomendações e avisos pessoais);
- `backfillCardLinks` virou um no-op de compatibilidade (o original era um
  reparo único com títulos do feed pessoal; use `updateCardLinks`);
- nome padrão do perfil é genérico ("Você") em vez do nome do dono —
  inclusive o padrão na migração `0002`, pensado para banco novo;
- exemplos pessoais em comentários/descrições de ações e interruptores de
  acompanhamento foram generalizados;
- o catálogo de boas-vindas virou títulos fictícios e as capas de obras de
  terceiros saíram (arte de cartão vem de `imageUrl`/blob em tempo de uso);
- o mascote aparece só como "gato tigrado", sem nome próprio;
- o fuso padrão é `America/Sao_Paulo` (`APP_TIME_ZONE` no cliente e no
  servidor), em vez do fuso pessoal da instalação original;
- o caminho absoluto do SDK virou `./vendor/space-sdk.tgz`;
- ficaram de fora: banco de dados e blobs (dados), builds, auditorias e
  documentos internos de construção.

O fuso fica em `APP_TIME_ZONE` (`client/src/App.tsx` e
`server/src/actions.ts`, mantenha os dois iguais): relógio, aba Hoje e
expiração seguem esse fuso.
