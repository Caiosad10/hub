import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Single-row profile: who the user is in the hub, onboarding state, chosen
// title/avatar, wave theme and notification toggles.
export const profile = sqliteTable("profile", {
  id: integer("id").primaryKey(),
  name: text("name").notNull().default("Você"),
  onboarded: integer("onboarded").notNull().default(0),
  selectedTitle: text("selected_title"),
  waveTheme: integer("wave_theme").notNull().default(0),
  toggles: text("toggles").notNull().default("{}"),
  // Escolha do sorteio da aba Hoje, guardada pro dia (data no fuso do app).
  todayPickId: integer("today_pick_id"),
  todayPickDate: text("today_pick_date"),
});

// Taste profile built from the Netflix-style onboarding catalog and refined
// by recommendation answers.
export const tastePicks = sqliteTable("taste_picks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  kind: text("kind").notNull(),
  tags: text("tags").notNull().default("[]"),
  source: text("source").notNull().default("catalogo"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const feedCards = sqliteTable("feed_cards", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  slug: text("slug").notNull(),
  kicker: text("kicker").notNull(),
  ago: text("ago").notNull().default(""),
  title: text("title").notNull(),
  status: text("status").notNull().default(""),
  amber: integer("amber").notNull().default(0),
  sub: text("sub").notNull().default(""),
  imageKey: text("image_key"),
  imageBlobKey: text("image_blob_key"),
  text1: text("text1").notNull().default(""),
  text2: text("text2").notNull().default(""),
  facts: text("facts").notNull().default("[]"),
  backlogTitle: text("backlog_title"),
  backlogSub: text("backlog_sub"),
  backlogKind: text("backlog_kind"),
  // Título da base do usuário que este cartão acompanha (novidade,
  // curiosidade ou easter egg sobre algo que ele joga/assiste/descobre).
  topicTitle: text("topic_title"),
  category: text("category"),
  // Reação do usuário ao cartão: "like" (gostei), "dislike" (não gostei)
  // ou null. Alimenta a base de gosto: mais do que ele gostou, menos do
  // que ele não gostou (informação chata, spoiler).
  reaction: text("reaction"),
  // Vídeo do cartão (trailer/teaser): link direto pra fora (YouTube),
  // sem play embutido — no iPad o embed só redirecionava em duas etapas.
  videoUrl: text("video_url"),
  videoLabel: text("video_label"),
  // Fonte da notícia/guia: o cartão resume, mas o link leva à matéria
  // completa (onde localizar/fazer o easter egg, assistir na fonte…).
  sourceUrl: text("source_url"),
  sourceLabel: text("source_label"),
  linkLabel: text("link_label"),
  // Interação que arquiva: coração, quero ou descobrir mais. Só abrir
  // e ler não conta. Ao expirar (24h da entrada): curtido/interagido
  // vai pro histórico; sem interação some sem deixar sinal; coração
  // partido some e deixa o sinal em feed_signals.
  interactedAt: integer("interacted_at", { mode: "timestamp_ms" }),
  // Data/hora do acontecimento (lançamento, episódio, ingresso do dia):
  // é ela que decide se o cartão entra na aba Hoje — recorte do feed
  // com o que é de hoje de fato (fuso do app), fora só o "não gostei".
  // Cartão com evento futuro não expira antes do dia do evento.
  eventAt: integer("event_at", { mode: "timestamp_ms" }),
  // Decisão na aba Hoje (vou | dispensar | lista) e o dia (fuso do app) em
  // que ela vale: resolvido sai do deck de hoje, o feed não muda.
  hojeAction: text("hoje_action"),
  hojeActionDate: text("hoje_action_date"),
  archivedAt: integer("archived_at", { mode: "timestamp_ms" }),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
  seen: integer("seen").notNull().default(0),
  sort: integer("sort").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// state: 0 quero, 1 jogando/assistindo, 2 já vi/zerei,
// 3 quero descobrir mais (acompanhando: alimenta feed e recomendações).
export const backlogItems = sqliteTable("backlog_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  sub: text("sub").notNull().default(""),
  kind: text("kind").notNull(),
  imageKey: text("image_key"),
  imageBlobKey: text("image_blob_key"),
  state: integer("state").notNull().default(0),
  sort: integer("sort").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  // Remoção suave: dá pra desfazer o toque errado sem perder capa/nota.
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
});

export const recommendations = sqliteTable("recommendations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  kind: text("kind").notNull(),
  kicker: text("kicker").notNull().default(""),
  why: text("why").notNull().default(""),
  sub: text("sub").notNull().default(""),
  imageKey: text("image_key"),
  imageBlobKey: text("image_blob_key"),
  // Título da base do usuário do qual esta recomendação ramifica
  // (similar a algo que ele adicionou, acompanha ou já viu).
  basedOn: text("based_on"),
  answer: text("answer"),
  // Reação do usuário à recomendação: "like", "dislike" ou null.
  reaction: text("reaction"),
  videoUrl: text("video_url"),
  videoLabel: text("video_label"),
  sourceUrl: text("source_url"),
  sourceLabel: text("source_label"),
  linkLabel: text("link_label"),
  // Respondida sai da fileira 24h depois (arquivada, sinal preservado).
  answeredAt: integer("answered_at", { mode: "timestamp_ms" }),
  archivedAt: integer("archived_at", { mode: "timestamp_ms" }),
  // Retrato do destino da decisão no deck Para você, pra desfazer
  // sem apagar título/estado que já era do usuário: quero/já vi entram
  // no Acompanhando (criando ou atualizando o existente); não entra
  // na lista de evitar. Desfazer reverte exatamente esse efeito.
  decisionBacklogItemId: integer("decision_backlog_item_id"),
  decisionCreatedItem: integer("decision_created_item").notNull().default(0),
  decisionPreviousState: integer("decision_previous_state"),
  decisionPreviousDeletedAt: integer("decision_previous_deleted_at", {
    mode: "timestamp_ms",
  }),
  decisionCreatedTastePick: integer("decision_created_taste_pick")
    .notNull()
    .default(0),
  decisionCreatedAvoid: integer("decision_created_avoid").notNull().default(0),
  sort: integer("sort").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const notices = sqliteTable("notices", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  whenLabel: text("when_label").notNull(),
  what: text("what").notNull(),
  sort: integer("sort").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" }),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
});

// Sinal que fica quando um cartão com coração partido expira: o cartão
// some sem ser armazenado, mas o "não quero isso nem o relacionado"
// continua legível em getTasteBase.
export const feedSignals = sqliteTable("feed_signals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  topicTitle: text("topic_title"),
  category: text("category").notNull().default("novidade"),
  reaction: text("reaction").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Lembrete acionável da aba Hoje: promoção, disponibilidade, lançamento
// ou resgate de "quero" parado. Fica até o usuário resolver (bora,
// lembrar depois ou dispensar) — diferente do cartão de feed, que
// anuncia e expira em 24h. Promoção/disponibilidade só entra com fonte
// e data de checagem.
export const reminders = sqliteTable("reminders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  backlogItemId: integer("backlog_item_id"),
  title: text("title").notNull(),
  kind: text("kind").notNull(),
  type: text("type").notNull(),
  headline: text("headline").notNull(),
  detail: text("detail").notNull().default(""),
  sourceLabel: text("source_label"),
  sourceUrl: text("source_url"),
  checkedAt: integer("checked_at", { mode: "timestamp_ms" }),
  dueAt: integer("due_at", { mode: "timestamp_ms" }),
  status: text("status").notNull().default("active"),
  snoozedUntil: integer("snoozed_until", { mode: "timestamp_ms" }),
  imageKey: text("image_key"),
  imageBlobKey: text("image_blob_key"),
  sort: integer("sort").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Interesses manuais do Perfil de gosto: tags que o usuário adiciona
// por trilha, com polaridade. "quero-mais" recomenda a partir da tag
// (sem depender de título no Acompanhando); "evitar" afasta. Separado
// das tags derivadas do catálogo de boas-vindas (só leitura).
export const manualInterests = sqliteTable("manual_interests", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull(),
  tag: text("tag").notNull(),
  polarity: text("polarity").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Lista de evitar/não gostei do Para você: arrastar pra esquerda
// (Não) põe o título aqui — sinal explícito pra não recomendar mais
// aquilo nem o relacionado. Desfazer a decisão tira da lista.
export const avoidedTitles = sqliteTable("avoided_titles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  kind: text("kind").notNull(),
  basedOn: text("based_on"),
  recommendationId: integer("recommendation_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
