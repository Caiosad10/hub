// Hub — server actions.
//
// The hub is fed two ways: the user interacting in the UI (backlog states,
// recommendation answers, onboarding taste picks), and an agent adding
// content later through addFeedCard / addRecommendation / addBacklogItem.
// This exported copy ships with no personal seed content: it starts empty
// (see seedInitial) and fills up from the user's own interactions.

import {
defineAction,
z,
type ActionsModule,
type Ctx,
} from "@hatch/space-sdk";
import { and, asc, eq } from "drizzle-orm";
import * as schema from "./schema";

const kindSchema = z.enum(["jogo", "anime", "série", "filme"]);
type Kind = z.infer<typeof kindSchema>;

// Points per completion, by kind. Level grows with the total.
const POINTS: Record<Kind, number> = {
  jogo: 100,
  série: 80,
  anime: 60,
  filme: 40,
};

const TITLE_IDS = new Set([
  "anime-0", "anime-1", "anime-2", "anime-3", "anime-4", "anime-5", "anime-6",
  "jogo-0", "jogo-1", "jogo-2", "jogo-3", "jogo-4", "jogo-5", "jogo-6",
  "filme-0", "filme-1", "filme-2", "filme-3", "filme-4", "filme-5", "filme-6",
  "serie-0", "serie-1", "serie-2", "serie-3", "serie-4", "serie-5", "serie-6",
]);

async function ensureProfile(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.profile);
  const existing = rows[0];
  if (existing) return existing;
  const [created] = await db
    .insert(schema.profile)
    .values({ id: 1, name: "Você" })
    .returning();
  if (!created) throw new Error("profile insert returned no rows");
  return created;
}

async function imageUrl(ctx: Ctx, blobKey: string | null): Promise<string | null> {
  if (!blobKey) return null;
  try {
    return await ctx.blobs.getUrl(blobKey);
  } catch {
    return null;
  }
}

// Dimensões lidas do cabeçalho do arquivo (PNG/JPEG/WebP/GIF), sem
// decodificar a imagem. Serve pra recusar miniatura: uma imagem
// minúscula esticada num cartão fica horrível no feed — capa de
// cartão precisa de resolução de verdade.
function imageDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  const u16be = (o: number) => ((bytes[o] ?? 0) << 8) | (bytes[o + 1] ?? 0);
  const u16le = (o: number) => (bytes[o] ?? 0) | ((bytes[o + 1] ?? 0) << 8);
  const u32be = (o: number) =>
    ((bytes[o] ?? 0) << 24) |
    ((bytes[o + 1] ?? 0) << 16) |
    ((bytes[o + 2] ?? 0) << 8) |
    (bytes[o + 3] ?? 0);
  const ascii = (o: number, n: number) =>
    String.fromCharCode(...bytes.slice(o, o + n));
  if (bytes.length < 30) return null;
  // PNG: IHDR logo depois da assinatura
  if (ascii(1, 3) === "PNG") {
    return { width: u32be(16), height: u32be(20) };
  }
  // GIF
  if (ascii(0, 4) === "GIF8") {
    return { width: u16le(6), height: u16le(8) };
  }
  // WebP
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const chunk = ascii(12, 4);
    if (chunk === "VP8X") {
      const w =
        (bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16);
      const h =
        (bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16);
      return { width: w + 1, height: h + 1 };
    }
    if (chunk === "VP8L" && bytes[20] === 0x2f) {
      const bits =
        (bytes[21] ?? 0) |
        ((bytes[22] ?? 0) << 8) |
        ((bytes[23] ?? 0) << 16) |
        ((bytes[24] ?? 0) << 24);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
      };
    }
    if (chunk === "VP8 ") {
      return {
        width: u16le(26) & 0x3fff,
        height: u16le(28) & 0x3fff,
      };
    }
    return null;
  }
  // JPEG: procura um marcador SOF
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let o = 2;
    while (o + 9 < bytes.length) {
      if (bytes[o] !== 0xff) {
        o += 1;
        continue;
      }
      const marker = bytes[o + 1] ?? 0;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        o += 2;
        continue;
      }
      const len = u16be(o + 2);
      const isSof =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        return { width: u16be(o + 7), height: u16be(o + 5) };
      }
      if (len < 2) return null;
      o += 2 + len;
    }
  }
  return null;
}

// Piso de qualidade da capa: lado maior >= 640 e lado menor >= 320.
// Abaixo disso é miniatura esticada no cartão (240x252) e no banner do
// detalhe — melhor entrar sem capa e completar depois com arte de
// verdade do que publicar imagem borrada.
const COVER_MIN_LONG = 640;
const COVER_MIN_SHORT = 320;

// When an agent adds content with a cover URL, fetch the bytes into blob
// storage so the artifact owns them. Failure keeps the row imageless.
async function fetchCover(
  ctx: Ctx,
  url: string,
): Promise<{ key: string | null; reason: string | null }> {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:")
      return { key: null, reason: "A URL da imagem precisa ser https." };
    const res = await fetch(url, {
      headers: {
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
        accept: "image/png,image/jpeg,image/webp,image/gif,image/*;q=0.8",
      },
    });
    if (!res.ok)
      return {
        key: null,
        reason: `Não consegui baixar a imagem dessa URL (HTTP ${res.status}).`,
      };
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.startsWith("image/"))
      return { key: null, reason: "Essa URL não devolveu uma imagem." };
    // AVIF is refused when the artifact is shared; keep the row imageless
    // so a PNG/JPEG/WEBP cover can be supplied instead.
    if (contentType.startsWith("image/avif"))
      return {
        key: null,
        reason: "Imagem AVIF não serve aqui — manda PNG, JPEG ou WEBP.",
      };
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > 6_000_000)
      return {
        key: null,
        reason: "Imagem vazia ou maior que 6 MB.",
      };
    const dims = imageDimensions(bytes);
    if (
      dims &&
      (Math.max(dims.width, dims.height) < COVER_MIN_LONG ||
        Math.min(dims.width, dims.height) < COVER_MIN_SHORT)
    ) {
      return {
        key: null,
        reason: `Imagem pequena demais (${dims.width}x${dims.height}): capa de cartão precisa de pelo menos ${COVER_MIN_LONG}px no lado maior e ${COVER_MIN_SHORT}px no menor, senão fica borrada no feed. Manda a arte oficial em resolução maior.`,
      };
    }
    const key = `cover-${crypto.randomUUID()}`;
    await ctx.blobs.put(key, bytes, { contentType });
    return { key, reason: null };
  } catch {
    return { key: null, reason: "Não consegui baixar a imagem dessa URL." };
  }
}

async function fetchCoverToBlob(ctx: Ctx, url: string): Promise<string | null> {
  return (await fetchCover(ctx, url)).key;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Fuso do app (aba Hoje, expiração, compromissos): mantenha em sincronia
// com APP_TIME_ZONE no cliente (client/src/App.tsx).
const APP_TIME_ZONE = "America/Sao_Paulo";

// Teto da pilha do Para você: no
// máximo 50 recomendações pendentes (sem decisão). Espaço só libera
// quando ele responde Quero/Já vi/Não — reação de coração sozinha
// não libera vaga. A regra é do servidor: addRecommendation recusa
// acima do teto e desfazer decisão não passa dele.
const RECOMMENDATION_PENDING_LIMIT = 50;

// Variantes de edição que são o mesmo título, não uma recomendação
// nova: "Jogo Exemplo: Ultimate Edition" e "Jogo Exemplo Ultimate
// Edition" colidem. Só sufixo no fim do título normalizado; sequência
// com número ou subtítulo distinto continua distinta.
const EDITION_SUFFIXES = [
  "game of the year edition",
  "director s cut",
  "directors cut",
  "definitive edition",
  "anniversary edition",
  "complete edition",
  "ultimate edition",
  "enhanced edition",
  "special edition",
  "deluxe edition",
  "gold edition",
  "goty edition",
  "edicao definitiva",
  "edicao remasterizada",
  "edicao completa",
  "edicao especial",
  "remastered",
  "remaster",
  "goty",
];

// Título comparável pra barrar repetido: caixa baixa, sem acentos
// ("Título com ō" = "Titulo com o"), sem pontuação
// ("Filme: A Batalha…" = "Filme - A Batalha…"), espaços únicos e sem
// sufixo de edição. O tipo (jogo/anime/série/filme) entra na
// comparação junto, então o mesmo título em outra trilha não barra.
function normalizeRecommendationTitle(title: string): string {
  let normalized = title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const suffix of EDITION_SUFFIXES) {
      if (normalized.endsWith(` ${suffix}`)) {
        normalized = normalized.slice(0, -(suffix.length + 1)).trim();
        stripped = true;
        break;
      }
    }
  }
  return normalized;
}

function recommendationLimitInfo(
  recs: { answer: string | null; archivedAt: Date | null }[],
) {
  const pendingCount = recs.filter((r) => !r.answer && !r.archivedAt).length;
  return {
    pendingCount,
    limit: RECOMMENDATION_PENDING_LIMIT,
    freeSlots: Math.max(0, RECOMMENDATION_PENDING_LIMIT - pendingCount),
  };
}

function appDateKey(date: Date): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      timeZone: APP_TIME_ZONE,
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

// Vídeo do cartão: link direto pra fora (YouTube), sem play embutido —
// no iPad o embed só redirecionava pro YouTube em duas etapas.
function youtubeId(url: string): string | null {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^(www\.|m\.)/, "");
    let id: string | null = null;
    if (host === "youtu.be") id = parsed.pathname.split("/")[1] ?? null;
    else if (host === "youtube.com" || host === "youtube-nocookie.com") {
      if (parsed.pathname === "/watch") id = parsed.searchParams.get("v");
      else {
        const parts = parsed.pathname.split("/").filter(Boolean);
        if (parts[0] === "shorts" || parts[0] === "live" || parts[0] === "embed")
          id = parts[1] ?? null;
      }
    } else return null;
    return id && /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

function normalizeHttpsUrl(url: string | undefined, label: string): string | null {
  if (!url) return null;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:")
    throw new Error(`O link ${label} precisa ser https.`);
  return url;
}

function normalizeVideoUrl(url: string | undefined): string | null {
  if (!url) return null;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:")
    throw new Error("O link do vídeo precisa ser https.");
  const host = parsed.hostname.replace(/^(www\.|m\.)/, "");
  if (host === "youtube.com" || host === "youtu.be" || host === "youtube-nocookie.com") {
    const id = youtubeId(url);
    if (!id) throw new Error("Não reconheci o vídeo nesse link do YouTube.");
    return `https://www.youtube.com/watch?v=${id}`;
  }
  return url;
}

// Expiração de um dia, aplicada quando o hub abre (sem cron):
// - coração partido: some sem armazenar, mas o sinal fica;
// - curtido ou interagido (quero/descobrir): sai do feed pro histórico;
// - sem interação: some sem deixar sinal (pode voltar outro dia).
// Recomendação respondida arquiva 24h depois; aviso vencido some.
async function expireAndArchive(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const cards = await db.select().from(schema.feedCards);
  for (const card of cards) {
    if (card.archivedAt) continue;
    const baseExpiresAt =
      card.expiresAt ?? new Date(card.createdAt.getTime() + DAY_MS);
    // Cartão com data do acontecimento (ingresso do dia 19, lançamento)
    // não expira antes do dia dele: senão sumiria do feed e nunca
    // chegaria na aba Hoje. Vale um dia depois do evento.
    const expiresAt = card.eventAt
      ? new Date(Math.max(baseExpiresAt.getTime(), card.eventAt.getTime() + DAY_MS))
      : baseExpiresAt;
    if (expiresAt.getTime() > now.getTime()) continue;
    if (card.reaction === "dislike") {
      await db.insert(schema.feedSignals).values({
        title: card.title,
        topicTitle: card.topicTitle,
        category: card.category ?? "novidade",
        reaction: "dislike",
      });
      await db.delete(schema.feedCards).where(eq(schema.feedCards.id, card.id));
    } else if (card.reaction === "like" || card.interactedAt) {
      await db
        .update(schema.feedCards)
        .set({ archivedAt: now })
        .where(eq(schema.feedCards.id, card.id));
    } else {
      await db.delete(schema.feedCards).where(eq(schema.feedCards.id, card.id));
    }
  }
  const recs = await db.select().from(schema.recommendations);
  for (const rec of recs) {
    if (rec.archivedAt || !rec.answer || !rec.answeredAt) continue;
    if (rec.answeredAt.getTime() + DAY_MS <= now.getTime()) {
      await db
        .update(schema.recommendations)
        .set({ archivedAt: now })
        .where(eq(schema.recommendations.id, rec.id));
    }
  }
  const notices = await db.select().from(schema.notices);
  for (const notice of notices) {
    if (notice.expiresAt && notice.expiresAt.getTime() <= now.getTime()) {
      await db.delete(schema.notices).where(eq(schema.notices.id, notice.id));
    }
  }
}

const reminderTypeSchema = z.enum([
  "promocao",
  "disponibilidade",
  "lancamento",
  "resgate",
  "manual",
]);
function parseJsonArray(value: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Tudo que o usuário adiciona (qualquer estado) vira base de gosto:
// é dessa base que ramificam recomendações similares e cartões de
// novidades/curiosidades/easter eggs no feed.
async function ensureTasteBase(ctx: Ctx, title: string, kind: string) {
  const db = ctx.db<typeof schema>();
  const existing = await db
    .select()
    .from(schema.tastePicks)
    .where(eq(schema.tastePicks.title, title));
  if (existing.length === 0) {
    await db.insert(schema.tastePicks).values({
      title,
      kind,
      tags: "[]",
      source: "adicionado",
    });
  }
}

const feedCardOut = z.object({
  id: z.number(),
  slug: z.string(),
  kicker: z.string(),
  ago: z.string(),
  title: z.string(),
  status: z.string(),
  amber: z.boolean(),
  sub: z.string(),
  imageKey: z.string().nullable(),
  imageUrl: z.string().nullable(),
  text1: z.string(),
  text2: z.string(),
  facts: z.array(z.tuple([z.string(), z.string()])),
  backlogTitle: z.string().nullable(),
  backlogSub: z.string().nullable(),
  backlogKind: z.string().nullable(),
  topicTitle: z.string().nullable(),
  category: z.string(),
  reaction: z.string().nullable(),
  videoUrl: z.string().nullable(),
  videoLabel: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  sourceLabel: z.string().nullable(),
  linkLabel: z.string().nullable(),
  expiresAt: z.string().nullable(),
  eventAt: z.string().nullable(),
  hojeAction: z.string().nullable(),
  hojeActionDate: z.string().nullable(),
  archivedAt: z.string().nullable(),
  seen: z.boolean(),
});

const backlogOut = z.object({
  id: z.number(),
  title: z.string(),
  sub: z.string(),
  kind: z.string(),
  imageKey: z.string().nullable(),
  imageUrl: z.string().nullable(),
  state: z.number(),
  createdAt: z.string(),
});

const recOut = z.object({
  id: z.number(),
  title: z.string(),
  kind: z.string(),
  kicker: z.string(),
  why: z.string(),
  sub: z.string(),
  imageKey: z.string().nullable(),
  imageUrl: z.string().nullable(),
  basedOn: z.string().nullable(),
  answer: z.string().nullable(),
  reaction: z.string().nullable(),
  videoUrl: z.string().nullable(),
  videoLabel: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  sourceLabel: z.string().nullable(),
  linkLabel: z.string().nullable(),
  answeredAt: z.string().nullable(),
});

const interestOut = z.object({
  id: z.number(),
  kind: z.string(),
  tag: z.string(),
  polarity: z.string(),
});

export const Actions = {
  getState: defineAction({
    description:
      "Returns the whole media hub state: profile, taste picks, feed cards, backlog, recommendations, notices, completion counts, points and level. recommendationPendingCount/recommendationLimit (50)/recommendationFreeSlots expose the Para você pile cap: at most 50 undecided recommendations, a slot only frees when the user answers Quero/Já vi/Não (a heart reaction alone does not free one).",
    request: z.object({}),
    response: z.object({
      profile: z.object({
        name: z.string(),
        onboarded: z.boolean(),
        selectedTitle: z.string().nullable(),
        waveTheme: z.number(),
        toggles: z.record(z.string(), z.boolean()),
      }),
      tastePicks: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          kind: z.string(),
          tags: z.array(z.string()),
          source: z.string(),
        }),
      ),
      feed: z.array(feedCardOut),
      history: z.array(feedCardOut),
      backlog: z.array(backlogOut),
      recommendations: z.array(recOut),
      // Decisões do deck Para você (quero/já vi/não), inclusive as já
      // arquivadas da pilha: é o Histórico com desfazer.
      recommendationHistory: z.array(recOut),
      // Tags manuais do Perfil de gosto, por trilha e polaridade.
      interests: z.array(interestOut),
      notices: z.array(
        z.object({ id: z.number(), whenLabel: z.string(), what: z.string() }),
      ),
      counts: z.object({
        anime: z.number(),
        jogo: z.number(),
        filme: z.number(),
        serie: z.number(),
      }),
      points: z.number(),
      level: z.number(),
      unseenCount: z.number(),
      // Teto da pilha do Para você: pendentes sem decisão, limite
      // (50) e vagas livres — vaga só libera com Quero/Já vi/Não.
      recommendationPendingCount: z.number(),
      recommendationLimit: z.number(),
      recommendationFreeSlots: z.number(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      await expireAndArchive(ctx);
      const profile = await ensureProfile(ctx);
      const [picks, feed, backlog, recs, notices, interests] = await Promise.all([
        db.select().from(schema.tastePicks).orderBy(asc(schema.tastePicks.id)),
        db
          .select()
          .from(schema.feedCards)
          .orderBy(asc(schema.feedCards.sort), asc(schema.feedCards.id)),
        db
          .select()
          .from(schema.backlogItems)
          .orderBy(asc(schema.backlogItems.sort), asc(schema.backlogItems.id)),
        db
          .select()
          .from(schema.recommendations)
          .orderBy(asc(schema.recommendations.sort), asc(schema.recommendations.id)),
        db.select().from(schema.notices).orderBy(asc(schema.notices.sort), asc(schema.notices.id)),
        db
          .select()
          .from(schema.manualInterests)
          .orderBy(asc(schema.manualInterests.id)),
      ]);

      const activeBacklog = backlog.filter((b) => !b.deletedAt);
      const activeFeed = feed.filter((f) => !f.archivedAt);
      const historyCards = feed
        .filter((f) => f.archivedAt)
        .sort(
          (a, b) =>
            (b.archivedAt?.getTime() ?? 0) - (a.archivedAt?.getTime() ?? 0),
        );
      const activeRecs = recs.filter((r) => !r.archivedAt);
      const historyRecs = recs
        .filter((r) => r.answer)
        .sort(
          (a, b) =>
            (b.answeredAt?.getTime() ?? 0) - (a.answeredAt?.getTime() ?? 0),
        );
      const mapRec = async (r: (typeof recs)[number]) => ({
        id: r.id,
        title: r.title,
        kind: r.kind,
        kicker: r.kicker,
        why: r.why,
        sub: r.sub,
        imageKey: r.imageKey,
        imageUrl: await imageUrl(ctx, r.imageBlobKey),
        basedOn: r.basedOn,
        answer: r.answer,
        reaction: r.reaction,
        videoUrl: r.videoUrl,
        videoLabel: r.videoLabel,
        sourceUrl: r.sourceUrl,
        sourceLabel: r.sourceLabel,
        linkLabel: r.linkLabel,
        answeredAt: r.answeredAt?.toISOString() ?? null,
      });
      const mapFeedCard = async (f: (typeof feed)[number]) => ({
        id: f.id,
        slug: f.slug,
        kicker: f.kicker,
        ago: f.ago,
        title: f.title,
        status: f.status,
        amber: f.amber === 1,
        sub: f.sub,
        imageKey: f.imageKey,
        imageUrl: await imageUrl(ctx, f.imageBlobKey),
        text1: f.text1,
        text2: f.text2,
        facts: parseJsonArray(f.facts)
          .filter(
            (row): row is [string, string] =>
              Array.isArray(row) &&
              typeof row[0] === "string" &&
              typeof row[1] === "string",
          )
          .map((row): [string, string] => [row[0], row[1]]),
        backlogTitle: f.backlogTitle,
        backlogSub: f.backlogSub,
        backlogKind: f.backlogKind,
        topicTitle: f.topicTitle,
        category: f.category ?? "novidade",
        reaction: f.reaction,
        videoUrl: f.videoUrl,
        videoLabel: f.videoLabel,
        sourceUrl: f.sourceUrl,
        sourceLabel: f.sourceLabel,
        linkLabel: f.linkLabel,
        expiresAt: f.expiresAt?.toISOString() ?? null,
        eventAt: f.eventAt?.toISOString() ?? null,
        hojeAction: f.hojeAction,
        hojeActionDate: f.hojeActionDate,
        archivedAt: f.archivedAt?.toISOString() ?? null,
        seen: f.seen === 1,
      });

      const counts = { anime: 0, jogo: 0, filme: 0, serie: 0 };
      let points = 0;
      for (const item of activeBacklog) {
        if (item.state !== 2) continue;
        if (item.kind === "anime") counts.anime += 1;
        else if (item.kind === "jogo") counts.jogo += 1;
        else if (item.kind === "filme") counts.filme += 1;
        else if (item.kind === "série") counts.serie += 1;
        points += POINTS[item.kind as Kind] ?? 0;
      }
      const level = Math.floor(Math.sqrt(points / 100)) + 1;
      const recLimit = recommendationLimitInfo(recs);

      let toggles: Record<string, boolean> = {};
      try {
        const parsed: unknown = JSON.parse(profile.toggles);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          toggles = parsed as Record<string, boolean>;
        }
      } catch {
        toggles = {};
      }

      return {
        profile: {
          name: profile.name,
          onboarded: profile.onboarded === 1,
          selectedTitle: profile.selectedTitle,
          waveTheme: profile.waveTheme,
          toggles,
        },
        tastePicks: picks.map((p) => ({
          id: p.id,
          title: p.title,
          kind: p.kind,
          tags: parseJsonArray(p.tags).filter(
            (t): t is string => typeof t === "string",
          ),
          source: p.source,
        })),
        feed: await Promise.all(activeFeed.map(mapFeedCard)),
        history: await Promise.all(historyCards.map(mapFeedCard)),
        backlog: await Promise.all(
          activeBacklog.map(async (b) => ({
            id: b.id,
            title: b.title,
            sub: b.sub,
            kind: b.kind,
            imageKey: b.imageKey,
            imageUrl: await imageUrl(ctx, b.imageBlobKey),
            state: b.state,
            createdAt: b.createdAt.toISOString(),
          })),
        ),
        recommendations: await Promise.all(activeRecs.map(mapRec)),
        recommendationHistory: await Promise.all(historyRecs.map(mapRec)),
        interests: interests.map((interest) => ({
          id: interest.id,
          kind: interest.kind,
          tag: interest.tag,
          polarity: interest.polarity,
        })),
        notices: notices.map((n) => ({
          id: n.id,
          whenLabel: n.whenLabel,
          what: n.what,
        })),
        counts,
        points,
        level,
        unseenCount: activeFeed.filter((f) => f.seen === 0).length,
        recommendationPendingCount: recLimit.pendingCount,
        recommendationLimit: recLimit.limit,
        recommendationFreeSlots: recLimit.freeSlots,
      };
    },
  }),

  completeOnboarding: defineAction({
    description:
      "Saves the onboarding result: profile name and the catalog titles the user picked as their taste profile.",
    request: z.object({
      name: z.string().trim().min(1).max(40),
      picks: z
        .array(
          z.object({
            title: z.string().trim().min(1).max(120),
            kind: kindSchema,
            tags: z.array(z.string().trim().min(1).max(40)).max(8),
          }),
        )
        .max(40),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureProfile(ctx);
      await db
        .update(schema.profile)
        .set({ name: args.name, onboarded: 1 })
        .where(eq(schema.profile.id, 1));
      await db
        .delete(schema.tastePicks)
        .where(eq(schema.tastePicks.source, "catalogo"));
      for (const pick of args.picks) {
        await db.insert(schema.tastePicks).values({
          title: pick.title,
          kind: pick.kind,
          tags: JSON.stringify(pick.tags),
          source: "catalogo",
        });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setBacklogState: defineAction({
    description:
      "Sets a backlog item state: 0 quero, 1 jogando/assistindo, 2 concluído (já vi/zerei), 3 quero descobrir mais (acompanhando).",
    request: z.object({
      id: z.number().int().positive(),
      state: z.number().int().min(0).max(3),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.backlogItems)
        .set({
          state: args.state,
          completedAt: args.state === 2 ? new Date() : null,
        })
        .where(eq(schema.backlogItems.id, args.id));
      const rows = await db
        .select()
        .from(schema.backlogItems)
        .where(eq(schema.backlogItems.id, args.id));
      const item = rows[0];
      if (item) await ensureTasteBase(ctx, item.title, item.kind);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateBacklogItem: defineAction({
    description:
      "The user taps the cover/title of a row in Acompanhando and edits it in place — title, track/kind (jogo, anime, série, filme; fixes a title added to the wrong track), state (0 quero, 1 jogando/assistindo, 2 já vi/zerei, 3 quero descobrir mais) and their note (the motivo da adição, e.g. 'comprei ingresso pra sexta', 'comprei o jogo, já tô jogando') — without re-adding/duplicating the title and keeping the current cover until a replacement exists. The note is ACTIVE input, not just a record: every cycle that updates the feed or recommendations must read the notes (getTasteBase.notas). A note with a dated commitment (ticket for day 19, playing with someone Saturday, leaving streaming on day X) becomes feed reminder cards — see addFeedCard category 'compromisso'. The note's motive is also taste context for recommendations.",
    request: z.object({
      id: z.number().int().positive(),
      title: z.string().trim().min(1, "Escreve o nome do título.").max(120).optional(),
      kind: kindSchema.optional(),
      state: z.number().int().min(0).max(3),
      note: z.string().trim().max(280).default(""),
    }),
    response: z.object({
      ok: z.boolean(),
      title: z.string(),
      kind: z.string(),
      previousKind: z.string(),
      state: z.number(),
      note: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.backlogItems)
        .where(eq(schema.backlogItems.id, args.id));
      const item = rows[0];
      if (!item || item.deletedAt) throw new Error("Título não encontrado.");
      const title = args.title ?? item.title;
      const kind = args.kind ?? item.kind;
      if (title !== item.title) {
        const clash = await db
          .select()
          .from(schema.backlogItems)
          .where(eq(schema.backlogItems.title, title));
        if (clash.some((row) => row.id !== item.id && !row.deletedAt)) {
          throw new Error(
            `Já tem um “${title}” no Acompanhando — edita aquele ou usa outro nome.`,
          );
        }
      }
      // Capa fica como está (imageKey/imageBlobKey intactos): trocar
      // de trilha não apaga a capa atual sem substituta.
      await db
        .update(schema.backlogItems)
        .set({
          title,
          kind,
          state: args.state,
          sub: args.note,
          completedAt: args.state === 2 ? new Date() : null,
        })
        .where(eq(schema.backlogItems.id, args.id));
      if (title !== item.title || kind !== item.kind) {
        await db
          .update(schema.tastePicks)
          .set({ title, kind })
          .where(
            and(
              eq(schema.tastePicks.title, item.title),
              eq(schema.tastePicks.source, "adicionado"),
            ),
          );
      }
      await ensureTasteBase(ctx, title, kind);
      ctx.invalidateQueries();
      return {
        ok: true,
        title,
        kind,
        previousKind: item.kind,
        state: args.state,
        note: args.note,
      };
    },
  }),

  removeBacklogItem: defineAction({
    description:
      "Removes an item from the user's base (soft delete, so a mistaken tap can be undone with restoreBacklogItem without losing cover, note or state).",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.backlogItems)
        .where(eq(schema.backlogItems.id, args.id));
      const item = rows[0];
      await db
        .update(schema.backlogItems)
        .set({ deletedAt: new Date() })
        .where(eq(schema.backlogItems.id, args.id));
      if (item) {
        await db
          .delete(schema.tastePicks)
          .where(
            and(
              eq(schema.tastePicks.title, item.title),
              eq(schema.tastePicks.source, "adicionado"),
            ),
          );
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  restoreBacklogItem: defineAction({
    description:
      "Undoes removing a title from the user's base, restoring cover, note and state exactly as they were.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean(), title: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.backlogItems)
        .where(eq(schema.backlogItems.id, args.id));
      const item = rows[0];
      if (!item) throw new Error("Título não encontrado.");
      await db
        .update(schema.backlogItems)
        .set({ deletedAt: null })
        .where(eq(schema.backlogItems.id, args.id));
      await ensureTasteBase(ctx, item.title, item.kind);
      ctx.invalidateQueries();
      return { ok: true, title: item.title };
    },
  }),

  addMyTitle: defineAction({
    description:
      "The user adds a title themselves, any track (jogo, anime, filme, série), with state 0 quero, 1 jogando/assistindo, 2 já vi/zerei or 3 quero descobrir mais, plus their note (motivo da adição); re-adding the same title updates it (or he taps the card in Acompanhando and edits title/track/state/note via updateBacklogItem — never a duplicate). Everything added joins their taste base, which Muse uses to branch similar recommendations and feed cards (novidades, curiosidades, easter eggs). The note is read on every feed/recommendation update (getTasteBase.notas): a dated commitment in it (e.g. 'comprei ingresso pra sexta') becomes compromisso reminder cards in the feed, and the motive is taste context for recommendations.",
    request: z.object({
      title: z.string().trim().min(1, "Escreve o nome do título.").max(120),
      kind: kindSchema,
      state: z.number().int().min(0).max(3),
      note: z.string().trim().max(280).default(""),
    }),
    response: z.object({
      id: z.number(),
      title: z.string(),
      added: z.boolean(),
      state: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select()
        .from(schema.backlogItems)
        .where(eq(schema.backlogItems.title, args.title));
      const found = existing[0];
      const sub =
        args.note ||
        (args.state === 3
          ? "quero descobrir mais · adicionado por ti"
          : "adicionado por ti");
      if (found) {
        await db
          .update(schema.backlogItems)
          .set({
            kind: args.kind,
            state: args.state,
            sub: args.note ? args.note : found.sub,
            completedAt: args.state === 2 ? new Date() : null,
            deletedAt: null,
          })
          .where(eq(schema.backlogItems.id, found.id));
        await ensureTasteBase(ctx, args.title, args.kind);
        ctx.invalidateQueries();
        return { id: found.id, title: args.title, added: false, state: args.state };
      }
      const all = await db.select().from(schema.backlogItems);
      const minSort = all.reduce((min, b) => Math.min(min, b.sort), 0);
      const [inserted] = await db
        .insert(schema.backlogItems)
        .values({
          title: args.title,
          sub,
          kind: args.kind,
          state: args.state,
          sort: minSort - 1,
          completedAt: args.state === 2 ? new Date() : null,
        })
        .returning();
      if (!inserted) throw new Error("addMyTitle: insert returned no rows");
      await ensureTasteBase(ctx, args.title, args.kind);
      ctx.invalidateQueries();
      return { id: inserted.id, title: args.title, added: true, state: args.state };
    },
  }),

  addToBacklogFromFeed: defineAction({
    description:
      "Sends a feed card's title to the user's base with a state (0 quero, 1 jogando/assistindo, 2 já vi/zerei, 3 quero descobrir mais); updates the state if already there.",
    request: z.object({
      feedCardId: z.number().int().positive(),
      state: z.number().int().min(0).max(3).default(0),
    }),
    response: z.object({ added: z.boolean(), title: z.string(), state: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const cards = await db
        .select()
        .from(schema.feedCards)
        .where(eq(schema.feedCards.id, args.feedCardId));
      const card = cards[0];
      if (!card) throw new Error("Cartão não encontrado.");
      const title = card.backlogTitle ?? card.title;
      const kind = card.backlogKind ?? "jogo";
      const existing = await db
        .select()
        .from(schema.backlogItems)
        .where(eq(schema.backlogItems.title, title));
      const found = existing[0];
      await db
        .update(schema.feedCards)
        .set({ interactedAt: new Date(), seen: 1 })
        .where(eq(schema.feedCards.id, card.id));
      if (found) {
        await db
          .update(schema.backlogItems)
          .set({
            state: args.state,
            completedAt: args.state === 2 ? new Date() : null,
            deletedAt: null,
          })
          .where(eq(schema.backlogItems.id, found.id));
        await ensureTasteBase(ctx, title, kind);
        ctx.invalidateQueries();
        return { added: false, title, state: args.state };
      }
      const all = await db.select().from(schema.backlogItems);
      const minSort = all.reduce((min, b) => Math.min(min, b.sort), 0);
      await db.insert(schema.backlogItems).values({
        title,
        sub: card.backlogSub ?? card.sub,
        kind,
        imageKey: card.imageKey,
        imageBlobKey: card.imageBlobKey,
        state: args.state,
        sort: minSort - 1,
        completedAt: args.state === 2 ? new Date() : null,
      });
      await ensureTasteBase(ctx, title, kind);
      ctx.invalidateQueries();
      return { added: true, title, state: args.state };
    },
  }),

  answerRecommendation: defineAction({
    description:
      "Records the user's decision in the Para você match deck (drag right Quero, up Já vi, left Não; descobrir remains a legacy answer): Quero puts the title in Acompanhando as quero, Já vi puts it there as já vi/zerei (concluído) — updating the existing title instead of duplicating — and Não puts it on the avoid/não gostei list so the agent never recommends that or related again. Answering is what frees a slot in the 50-pending pile cap. The decision persists in the Para você history and can be reverted with undoRecommendationDecision, which removes exactly the destination effect and returns the card to the pile; decided cards never return to the pile except through undo.",
    request: z.object({
      id: z.number().int().positive(),
      answer: z.enum(["quero", "javi", "descobrir", "nao"]),
    }),
    response: z.object({ ok: z.boolean(), title: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.recommendations)
        .where(eq(schema.recommendations.id, args.id));
      const rec = rows[0];
      if (!rec) throw new Error("Recomendação não encontrada.");
      if (rec.answer) {
        throw new Error(
          "Essa recomendação já foi decidida. Desfaz no Histórico pra ela voltar pra pilha.",
        );
      }

      let decisionBacklogItemId: number | null = null;
      let decisionCreatedItem = 0;
      let decisionPreviousState: number | null = null;
      let decisionPreviousDeletedAt: Date | null = null;
      let decisionCreatedTastePick = 0;
      let decisionCreatedAvoid = 0;

      if (args.answer === "nao") {
        const existingAvoid = await db
          .select()
          .from(schema.avoidedTitles)
          .where(eq(schema.avoidedTitles.title, rec.title));
        const foundAvoid = existingAvoid.find((row) => row.kind === rec.kind);
        if (!foundAvoid) {
          await db.insert(schema.avoidedTitles).values({
            title: rec.title,
            kind: rec.kind,
            basedOn: rec.basedOn,
            recommendationId: rec.id,
          });
          decisionCreatedAvoid = 1;
        }
      } else {
        const existing = await db
          .select()
          .from(schema.backlogItems)
          .where(eq(schema.backlogItems.title, rec.title));
        const targetState =
          args.answer === "javi" ? 2 : args.answer === "descobrir" ? 3 : 0;
        const found = existing[0];
        if (!found) {
          const all = await db.select().from(schema.backlogItems);
          const minSort = all.reduce((min, item) => Math.min(min, item.sort), 0);
          const [inserted] = await db
            .insert(schema.backlogItems)
            .values({
              title: rec.title,
              sub: `${rec.sub} · veio das recomendações`,
              kind: rec.kind,
              imageKey: rec.imageKey,
              imageBlobKey: rec.imageBlobKey,
              state: targetState,
              sort: minSort - 1,
              completedAt: targetState === 2 ? new Date() : null,
            })
            .returning();
          if (!inserted) throw new Error("answerRecommendation: insert returned no rows");
          decisionBacklogItemId = inserted.id;
          decisionCreatedItem = 1;
        } else {
          decisionBacklogItemId = found.id;
          decisionPreviousState = found.state;
          decisionPreviousDeletedAt = found.deletedAt;
          await db
            .update(schema.backlogItems)
            .set({
              state: targetState,
              completedAt: targetState === 2 ? new Date() : null,
              deletedAt: null,
            })
            .where(eq(schema.backlogItems.id, found.id));
        }
        const picksBefore = await db
          .select()
          .from(schema.tastePicks)
          .where(eq(schema.tastePicks.title, rec.title));
        decisionCreatedTastePick = picksBefore.length === 0 ? 1 : 0;
        await ensureTasteBase(ctx, rec.title, rec.kind);
      }

      await db
        .update(schema.recommendations)
        .set({
          answer: args.answer,
          answeredAt: new Date(),
          archivedAt: null,
          decisionBacklogItemId,
          decisionCreatedItem,
          decisionPreviousState,
          decisionPreviousDeletedAt,
          decisionCreatedTastePick,
          decisionCreatedAvoid,
        })
        .where(eq(schema.recommendations.id, args.id));
      ctx.invalidateQueries();
      return { ok: true, title: rec.title };
    },
  }),

  undoRecommendationDecision: defineAction({
    description:
      "Undoes one Para você deck decision from the history: a Quero/Já vi title created by the decision leaves Acompanhando (or an existing title returns to its previous state), a Não title leaves the avoid list, and the recommendation card returns to the pile undecided. The pile cap still holds: if 50 recommendations are already pending, the undo is refused with an explanation and the decision stays untouched in the history until The user decides one from the pile.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean(), title: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.recommendations)
        .where(eq(schema.recommendations.id, args.id));
      const rec = rows[0];
      if (!rec) throw new Error("Recomendação não encontrada.");
      if (!rec.answer) throw new Error("Essa recomendação ainda não foi decidida.");

      // Desfazer devolve o cartão pra pilha, mas nunca acima do
      // teto: com 50 pendentes, recusa sem tocar em nada — a
      // decisão continua no Histórico e ele desfaz depois de
      // decidir uma da pilha.
      const allRecs = await db.select().from(schema.recommendations);
      const { pendingCount, limit } = recommendationLimitInfo(allRecs);
      if (pendingCount >= limit) {
        throw new Error(
          `A pilha do Para você já está cheia (${pendingCount}/${limit}). Decide uma recomendação antes de desfazer essa — ela continua no Histórico.`,
        );
      }

      if (rec.answer === "nao") {
        // Decisão antiga (antes do retrato) também sai da lista de
        // evitar: a linha foi semeada a partir dela na migração.
        await db
          .delete(schema.avoidedTitles)
          .where(eq(schema.avoidedTitles.recommendationId, rec.id));
        if (rec.decisionCreatedAvoid === 1) {
          const avoidRows = await db
            .select()
            .from(schema.avoidedTitles)
            .where(eq(schema.avoidedTitles.title, rec.title));
          for (const row of avoidRows) {
            if (row.kind === rec.kind) {
              await db
                .delete(schema.avoidedTitles)
                .where(eq(schema.avoidedTitles.id, row.id));
            }
          }
        }
      } else {
        let itemId = rec.decisionBacklogItemId;
        let createdItem = rec.decisionCreatedItem === 1;
        if (itemId === null) {
          // Decisão antiga, sem retrato: só tira do Acompanhando se o
          // título nasceu da recomendação (nota automática dela);
          // título que já era do usuário fica como está.
          const items = await db
            .select()
            .from(schema.backlogItems)
            .where(eq(schema.backlogItems.title, rec.title));
          const item = items[0];
          if (item && item.sub.includes("veio das recomendações")) {
            itemId = item.id;
            createdItem = true;
          }
        }
        if (itemId !== null) {
          if (createdItem) {
            await db
              .update(schema.backlogItems)
              .set({ deletedAt: new Date() })
              .where(eq(schema.backlogItems.id, itemId));
            if (rec.decisionCreatedTastePick === 1 || rec.decisionBacklogItemId === null) {
              await db
                .delete(schema.tastePicks)
                .where(
                  and(
                    eq(schema.tastePicks.title, rec.title),
                    eq(schema.tastePicks.source, "adicionado"),
                  ),
                );
            }
          } else if (rec.decisionPreviousState !== null) {
            await db
              .update(schema.backlogItems)
              .set({
                state: rec.decisionPreviousState,
                completedAt:
                  rec.decisionPreviousState === 2 ? new Date() : null,
                deletedAt: rec.decisionPreviousDeletedAt,
              })
              .where(eq(schema.backlogItems.id, itemId));
          }
        }
      }

      await db
        .update(schema.recommendations)
        .set({
          answer: null,
          answeredAt: null,
          archivedAt: null,
          decisionBacklogItemId: null,
          decisionCreatedItem: 0,
          decisionPreviousState: null,
          decisionPreviousDeletedAt: null,
          decisionCreatedTastePick: 0,
          decisionCreatedAvoid: 0,
        })
        .where(eq(schema.recommendations.id, args.id));
      ctx.invalidateQueries();
      return { ok: true, title: rec.title };
    },
  }),

  reactFeedCard: defineAction({
    description:
      "Records the user's reaction to a feed card: like (gostei — bring more of this news/category/topic), dislike (não gostei — bring less, e.g. boring info or spoilers), or null to clear. Exposed in getTasteBase.reactions for the agent to learn from.",
    request: z.object({
      id: z.number().int().positive(),
      reaction: z.enum(["like", "dislike"]).nullable(),
    }),
    response: z.object({ ok: z.boolean(), title: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.feedCards)
        .where(eq(schema.feedCards.id, args.id));
      const card = rows[0];
      if (!card) throw new Error("Cartão não encontrado.");
      await db
        .update(schema.feedCards)
        .set({
          reaction: args.reaction,
          interactedAt:
            args.reaction === "like" ? new Date() : card.interactedAt,
        })
        .where(eq(schema.feedCards.id, args.id));
      ctx.invalidateQueries();
      return { ok: true, title: card.title };
    },
  }),

  reactRecommendation: defineAction({
    description:
      "Records the user's reaction to a recommendation: like (gostei — more recommendations like this), dislike (não gostei — fewer like this), or null to clear. Independent from their quero/já vi answer, and a heart reaction alone does NOT free a slot in the 50-pending pile cap — only answering Quero/Já vi/Não does. Exposed in getTasteBase.reactions for the agent to learn from.",
    request: z.object({
      id: z.number().int().positive(),
      reaction: z.enum(["like", "dislike"]).nullable(),
    }),
    response: z.object({ ok: z.boolean(), title: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.recommendations)
        .where(eq(schema.recommendations.id, args.id));
      const rec = rows[0];
      if (!rec) throw new Error("Recomendação não encontrada.");
      await db
        .update(schema.recommendations)
        .set({ reaction: args.reaction })
        .where(eq(schema.recommendations.id, args.id));
      ctx.invalidateQueries();
      return { ok: true, title: rec.title };
    },
  }),

  markFeedSeen: defineAction({
    description: "Marks feed cards as seen, clearing the new-cards badge.",
    request: z.object({
      ids: z.array(z.number().int().positive()).max(200).optional(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (args.ids && args.ids.length > 0) {
        for (const id of args.ids) {
          await db
            .update(schema.feedCards)
            .set({ seen: 1 })
            .where(eq(schema.feedCards.id, id));
        }
      } else {
        const cards = await db.select().from(schema.feedCards);
        for (const card of cards) {
          if (!card.archivedAt && card.seen === 0) {
            await db
              .update(schema.feedCards)
              .set({ seen: 1 })
              .where(eq(schema.feedCards.id, card.id));
          }
        }
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  selectTitle: defineAction({
    description:
      "Sets the user's chosen profile title/avatar (an unlocked title id like anime-2).",
    request: z.object({ titleId: z.string().max(20) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      if (!TITLE_IDS.has(args.titleId)) throw new Error("Título desconhecido.");
      const db = ctx.db<typeof schema>();
      await ensureProfile(ctx);
      await db
        .update(schema.profile)
        .set({ selectedTitle: args.titleId })
        .where(eq(schema.profile.id, 1));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setWaveTheme: defineAction({
    description: "Saves the silk-wave background theme index (0 teal, 1 blue, 2 violet, 3 ember, 4 magenta, 5 golden, 6 lime, 7 ruby, 8 cyan, 9 sunset, 10 forest, 11 ultraviolet).",
    request: z.object({ theme: z.number().int().min(0).max(11) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureProfile(ctx);
      await db
        .update(schema.profile)
        .set({ waveTheme: args.theme })
        .where(eq(schema.profile.id, 1));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setToggle: defineAction({
    description: "Saves a settings toggle (notification follow-ups) by key.",
    request: z.object({
      key: z.string().trim().min(1).max(40),
      on: z.boolean(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const profile = await ensureProfile(ctx);
      let toggles: Record<string, boolean> = {};
      try {
        const parsed: unknown = JSON.parse(profile.toggles);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          toggles = parsed as Record<string, boolean>;
        }
      } catch {
        toggles = {};
      }
      toggles[args.key] = args.on;
      await db
        .update(schema.profile)
        .set({ toggles: JSON.stringify(toggles) })
        .where(eq(schema.profile.id, 1));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  removeTastePick: defineAction({
    description: "Removes one title from the user's taste profile.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.tastePicks).where(eq(schema.tastePicks.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addManualInterest: defineAction({
    description:
      "The user adds a manual interest tag to their taste profile, per track (jogo, filme, série, anime) and polarity: quero-mais (recommend more of this, branching from the tag itself without depending on a title in Acompanhando) or evitar (do not recommend this). Adding the same tag in the same track moves it to tthey chosen polarity instead of duplicating. Exposed in getTasteBase.interesses as an explicit signal for recommendation cycles.",
    request: z.object({
      tag: z.string().trim().min(1, "Escreve a tag do interesse.").max(60),
      kind: kindSchema,
      polarity: z.enum(["quero-mais", "evitar"]),
    }),
    response: z.object({
      id: z.number(),
      tag: z.string(),
      kind: z.string(),
      polarity: z.string(),
      added: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select()
        .from(schema.manualInterests)
        .where(eq(schema.manualInterests.kind, args.kind));
      const found = existing.find(
        (row) => row.tag.toLowerCase() === args.tag.toLowerCase(),
      );
      if (found) {
        await db
          .update(schema.manualInterests)
          .set({ tag: args.tag, polarity: args.polarity })
          .where(eq(schema.manualInterests.id, found.id));
        ctx.invalidateQueries();
        return {
          id: found.id,
          tag: args.tag,
          kind: args.kind,
          polarity: args.polarity,
          added: false,
        };
      }
      const [inserted] = await db
        .insert(schema.manualInterests)
        .values({ tag: args.tag, kind: args.kind, polarity: args.polarity })
        .returning();
      if (!inserted) throw new Error("addManualInterest: insert returned no rows");
      ctx.invalidateQueries();
      return {
        id: inserted.id,
        tag: args.tag,
        kind: args.kind,
        polarity: args.polarity,
        added: true,
      };
    },
  }),

  removeManualInterest: defineAction({
    description:
      "Removes one manual interest tag from the user's taste profile.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean(), tag: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.manualInterests)
        .where(eq(schema.manualInterests.id, args.id));
      const found = rows[0];
      await db
        .delete(schema.manualInterests)
        .where(eq(schema.manualInterests.id, args.id));
      ctx.invalidateQueries();
      return { ok: true, tag: found?.tag ?? "" };
    },
  }),

  resetOnboarding: defineAction({
    description:
      "Reopens the welcome catalog so the user can redo their taste profile from scratch.",
    request: z.object({}),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      await ensureProfile(ctx);
      await db
        .update(schema.profile)
        .set({ onboarded: 0 })
        .where(eq(schema.profile.id, 1));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // ---- Actions for an agent to feed the hub later ----

  addFeedCard: defineAction({
    description:
        "The agent adds a card to the user's feed: novidade, curiosidade or easter egg about a title they added or follow (set topicTitle to that title and category accordingly; read getTasteBase first to branch from their base). Include backlogTitle/backlogKind so they can send it to their queue; imageUrl is fetched into owned storage and MUST be real cover resolution (at least 640px on the long edge and 320px on the short edge — official key art/poster, never a thumbnail: a tiny image stretched on the card looks horrible and the user complained; undersized images are rejected, the card enters imageless and the response imageNote says why, so fix it right away with updateCardCover and a bigger art). sourceUrl + sourceLabel are REQUIRED: the exact article/guide/post the card came from, shown as a clickable 'ler a notícia completa' link so the user can go deeper (e.g. where to find/do an easter egg) — never publish a card without its source. If the card announces a trailer/teaser/promo/video and a watchable video exists, videoUrl is mandatory too (shown as a direct 'Abrir no YouTube' link right under the card photo, above the synopsis — there is NO embedded player, the user tested it on iPad and it only bounced them to YouTube in two steps, so never promise in-card playback); if the teaser is only an image/post with no video, point sourceUrl at that post/article and set linkLabel accordingly ('Ver a notícia completa'), never implying a video that is not there. The card expires 24h after entering: liked/interacted goes to their history, untouched disappears without a negative signal (the same topic may return later), disliked disappears but the signal stays. HOJE TAB (the user's definition): Hoje is a cut of this feed — only cards whose event happens TODAY (America/Sao_Paulo) show there, whether or not they interacted/liked; only a dislike keeps a card out. So whenever the news has a happening date (episode/film/game launch day, ticket/session day, event day, promo deadline), pass eventAt with that exact date/time: on that day the card surfaces in Hoje even if buried in the feed, and it does not expire before the event day. News about the past/future/curiosity with no happening today stays feed-only — still pass eventAt when the happening has a real date (e.g. teaser dropping on the 16th) so it lands in Hoje on the right day; omit eventAt only when there is no happening date at all. The legacy reminder.dueAt is still accepted and is treated as eventAt. NOTAS / COMPROMISSO (the user's rule): the feed is also built from their Acompanhando notes, not only from the agent feed — read getTasteBase.notas on every update. When a note carries a dated commitment of theirs (e.g. 'comprei ingresso pra sexta' on a film, 'vou jogar com amigos sábado', 'sai do streaming dia 20'), remind them THROUGH the feed with category 'compromisso' and topicTitle/backlogTitle set to that title: (1) days before, an advance card ('faltam X dias pra tu assistir ao filme — teu ingresso é sexta') with NO eventAt, so it expires in 24h like any card and does NOT prevail/survive until the day — never date the advance reminder; (2) on the day itself, a NEW card ('hoje é o dia de assistir ao filme, tu tem ingresso') WITH eventAt on that day (app time zone), so it falls into the Hoje tab. Check getTasteBase.feedRecente first so the same compromisso reminder is not posted twice the same day; a fresh advance reminder on a later day is fine. Compromisso cards come from their note, so sourceUrl/sourceLabel are optional for them (label defaults to 'tua nota no Acompanhando') and the cover is reused from the Acompanhando item when no imageUrl is passed — never invent an external source for their own commitment. Only act on a clear commitment the user recorded; a news-derived sub or an ambiguous date is not a commitment. New cards light only the hub bell, never chat. status is a short timing label only when it adds information (e.g. 'Hoje 15:00', '19 dez') — never 'Novo': the unseen signal is the NOVO tag, which clears when he sees the card, and a second 'new' signal only confuses the count. PT-BR FIRST (the user's standing rule): links, teasers, trailers and YouTube videos must prioritize Brazilian Portuguese sources/videos; use English only when no PT-BR option exists (they translate in the browser if needed).",
    request: z.object({
      kicker: z.string().trim().min(1).max(60),
      ago: z.string().trim().max(80).default(""),
      title: z.string().trim().min(1).max(120),
      status: z.string().trim().max(40).default(""),
      amber: z.boolean().default(true),
      sub: z.string().trim().max(220).default(""),
      text1: z.string().trim().max(1200).default(""),
      text2: z.string().trim().max(1200).default(""),
      facts: z
        .array(z.tuple([z.string().max(60), z.string().max(80)]))
        .max(6)
        .default([]),
      backlogTitle: z.string().trim().max(120).optional(),
      backlogSub: z.string().trim().max(160).optional(),
      backlogKind: kindSchema.optional(),
      topicTitle: z.string().trim().max(120).optional(),
      category: z
        .enum([
          "novidade",
          "curiosidade",
          "easter-egg",
          "lancamento",
          "evento",
          "compromisso",
        ])
        .default("novidade"),
      imageUrl: z.string().url().max(2000).optional(),
      videoUrl: z.string().url().max(2000).optional(),
      videoLabel: z.string().trim().max(60).optional(),
      // Obrigatórios pra notícia/guia; compromisso nasce da nota do
      // usuário no Acompanhando, então fonte externa é opcional nele.
      sourceUrl: z.string().url().max(2000).optional(),
      sourceLabel: z.string().trim().min(1).max(80).optional(),
      linkLabel: z.string().trim().max(80).optional(),
      noticeWhen: z.string().trim().max(40).optional(),
      noticeWhat: z.string().trim().max(160).optional(),
      noticeExpiresInHours: z.number().min(1).max(24 * 60).optional(),
      eventAt: z.string().datetime().optional(),
      reminder: z
        .object({
          type: reminderTypeSchema,
          headline: z.string().trim().min(1).max(160),
          detail: z.string().trim().max(400).default(""),
          dueAt: z.string().datetime().optional(),
          sourceLabel: z.string().trim().max(80).optional(),
          sourceUrl: z.string().url().max(2000).optional(),
        })
        .optional(),
    }),
    response: z.object({ id: z.number(), imageNote: z.string().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const isCompromisso = args.category === "compromisso";
      if (!isCompromisso && (!args.sourceUrl || !args.sourceLabel)) {
        throw new Error(
          "Cartão de notícia precisa de sourceUrl e sourceLabel (a matéria/guia de onde ele veio). Só compromisso, que nasce da nota do usuário, dispensa fonte externa.",
        );
      }
      const cover = args.imageUrl
        ? await fetchCover(ctx, args.imageUrl)
        : { key: null, reason: null };
      let blobKey = cover.key;
      let imageKey: string | null = null;
      if (isCompromisso && !blobKey) {
        // Compromisso reusa a capa do título no Acompanhando.
        const wanted = [args.topicTitle, args.backlogTitle, args.title].filter(
          (t): t is string => Boolean(t),
        );
        const items = await db.select().from(schema.backlogItems);
        const item = items.find(
          (b) => !b.deletedAt && wanted.includes(b.title),
        );
        if (item) {
          imageKey = item.imageKey;
          blobKey = item.imageBlobKey;
        }
      }
      const existing = await db.select().from(schema.feedCards);
      const minSort = existing.reduce(
        (min, c) => Math.min(min, c.sort),
        0,
      );
      let eventAt = args.eventAt
        ? new Date(args.eventAt)
        : args.reminder?.dueAt
          ? new Date(args.reminder.dueAt)
          : null;
      if (
        isCompromisso &&
        eventAt &&
        appDateKey(eventAt) > appDateKey(new Date())
      ) {
        // Regra do usuário: aviso antecipado de compromisso expira em
        // 24h e não prevalece até o dia. Data futura aqui viraria
        // sobrevivência — então o aviso fica sem data; o cartão do
        // dia é outro, novo, datado pro dia (e cai no Hoje).
        eventAt = null;
      }
      const [inserted] = await db
        .insert(schema.feedCards)
        .values({
          slug: `card-${Date.now()}`,
          kicker: args.kicker,
          ago: args.ago,
          title: args.title,
          status: args.status,
          amber: args.amber ? 1 : 0,
          sub: args.sub,
          imageKey,
          imageBlobKey: blobKey,
          text1: args.text1,
          text2: args.text2,
          facts: JSON.stringify(args.facts),
          backlogTitle: args.backlogTitle ?? args.title,
          backlogSub: args.backlogSub ?? args.sub,
          backlogKind: args.backlogKind ?? "jogo",
          topicTitle: args.topicTitle ?? args.backlogTitle ?? args.title,
          category: args.category,
          videoUrl: normalizeVideoUrl(args.videoUrl),
          videoLabel: args.videoLabel ?? null,
          sourceUrl: args.sourceUrl
            ? normalizeHttpsUrl(args.sourceUrl, "da fonte")
            : null,
          sourceLabel:
            args.sourceLabel ??
            (isCompromisso ? "tua nota no Acompanhando" : null),
          linkLabel: args.linkLabel ?? null,
          eventAt,
          expiresAt: new Date(
            Math.max(Date.now() + DAY_MS, (eventAt?.getTime() ?? 0) + DAY_MS),
          ),
          seen: 0,
          sort: minSort - 1,
        })
        .returning();
      if (!inserted) throw new Error("addFeedCard: insert returned no rows");
      if (args.noticeWhen && args.noticeWhat) {
        const notices = await db.select().from(schema.notices);
        const maxSort = notices.reduce((max, n) => Math.max(max, n.sort), 0);
        await db.insert(schema.notices).values({
          whenLabel: args.noticeWhen,
          what: args.noticeWhat,
          sort: maxSort + 1,
          createdAt: new Date(),
          expiresAt: new Date(
            Date.now() + (args.noticeExpiresInHours ?? 24 * 7) * 60 * 60 * 1000,
          ),
        });
      }
      ctx.invalidateQueries();
      return { id: inserted.id, imageNote: blobKey ? null : cover.reason };
    },
  }),

  addRecommendation: defineAction({
    description:
      "HARD CAP + NO REPEATS (server-enforced, the user's rule): the Para você pile holds at most 50 pending (undecided) recommendations. Check getTasteBase.paraVoce (pendentes/limite/vagasLivres) before publishing and never publish into a full pile — when 50 are pending this action refuses with added:false, reason:'limit' and the current pendingCount, creating nothing and no notice. A slot only frees when the user answers Quero/Já vi/Não; a heart like/dislike reaction alone does NOT free one. Duplicates are also refused with added:false, reason:'duplicate': normalized title (lowercase, accents and punctuation stripped, edition suffixes like Ultimate/Definitive/Complete Edition, Remastered or GOTY treated as the same title) + kind is checked against the pending pile, the answered history (quero/já vi/não), the avoid list and titles already in Acompanhando — 'Titulo com O' after 'Título com Ō' was answered, 'Filme: A Batalha' vs 'Filme - A Batalha' and 'Jogo Exemplo: Ultimate Edition' vs 'Jogo Exemplo Ultimate Edition' are all duplicates; a sequel with a different number/subtitle is not. Muse adds a curated recommendation to the Para você tab, similar to a title from the user's Acompanhando (set basedOn to that title) or to a manual interest tag they marked 'quero mais' in a track (set basedOn to that tag; read getTasteBase.interesses first) — recommendations branch from what they follow/want/already saw there and from their explicit interest tags, NOT only from his feed reactions, which are an extra signal. Never recommend a title on their avoid list (getTasteBase.listaEvitar — Para você 'Não' decisions) or anything related to it, nor a title matching an 'evitar' interest tag in that track. The Para você tab is a match deck (right Quero → Acompanhando as quero, up Já vi → Acompanhando as já vi/zerei, left Não → avoid list); decided cards never return to the pile except through undo in the history (itself refused while the pile is at the 50 cap). Read their notes (getTasteBase.notas) too: the motive they recorded ('quero ver por causa do diretor', 'comprei pelo co-op') is taste context, so the similar you pick and the why you write should honor the reason, not just the title. The why is written for their taste. imageUrl is fetched into owned storage. Pass videoUrl (official trailer) whenever one exists so the user can open it on YouTube (direct link, no embedded player), and sourceUrl/sourceLabel for the official page or article behind the recommendation — the user should always be able to click through to watch or read more. PT-BR FIRST (the user's standing rule): links, teasers, trailers and YouTube videos must prioritize Brazilian Portuguese sources/videos; use English only when no PT-BR option exists (they translate in the browser if needed).",
    request: z.object({
      title: z.string().trim().min(1).max(120),
      kind: kindSchema,
      kicker: z.string().trim().max(60).default(""),
      why: z.string().trim().min(1).max(600),
      sub: z.string().trim().max(120).default(""),
      basedOn: z.string().trim().max(120).optional(),
      imageUrl: z.string().url().max(2000).optional(),
      videoUrl: z.string().url().max(2000).optional(),
      videoLabel: z.string().trim().max(60).optional(),
      sourceUrl: z.string().url().max(2000).optional(),
      sourceLabel: z.string().trim().max(80).optional(),
      linkLabel: z.string().trim().max(80).optional(),
    }),
    response: z.object({
      // id só quando adicionou; recusa (teto/duplicata) volta
      // added:false com o motivo, sem criar registro nem aviso.
      id: z.number().nullable(),
      added: z.boolean(),
      reason: z.enum(["added", "limit", "duplicate"]),
      pendingCount: z.number(),
      limit: z.number(),
      freeSlots: z.number(),
      duplicateOf: z.string().nullable(),
      duplicateSource: z
        .enum(["pendente", "historico", "evitar", "acompanhando"])
        .nullable(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const normalizedTitle = normalizeRecommendationTitle(args.title);
      if (!normalizedTitle) {
        throw new Error("Esse título não tem letras nem números pra recomendar.");
      }

      // Teto + sem repetidos, conferidos antes de qualquer efeito
      // (nem baixar capa): duplicata compara título normalizado +
      // tipo contra pilha pendente, histórico respondido, lista de
      // evitar e Acompanhando. Recusa não cria registro nem aviso.
      const checkPile = async () => {
        const [recs, avoided, backlog] = await Promise.all([
          db.select().from(schema.recommendations),
          db.select().from(schema.avoidedTitles),
          db.select().from(schema.backlogItems),
        ]);
        const sameTitle = (title: string, kind: string) =>
          kind === args.kind &&
          normalizeRecommendationTitle(title) === normalizedTitle;
        const pendingDup = recs.find(
          (row) => !row.answer && !row.archivedAt && sameTitle(row.title, row.kind),
        );
        const historyDup = recs.find(
          (row) => row.answer && sameTitle(row.title, row.kind),
        );
        const avoidedDup = avoided.find((row) => sameTitle(row.title, row.kind));
        const backlogDup = backlog.find(
          (row) => !row.deletedAt && sameTitle(row.title, row.kind),
        );
        const duplicate = pendingDup
          ? { title: pendingDup.title, source: "pendente" as const }
          : historyDup
            ? { title: historyDup.title, source: "historico" as const }
            : avoidedDup
              ? { title: avoidedDup.title, source: "evitar" as const }
              : backlogDup
                ? { title: backlogDup.title, source: "acompanhando" as const }
                : null;
        return { recs, duplicate, ...recommendationLimitInfo(recs) };
      };
      const refusal = (
        check: Awaited<ReturnType<typeof checkPile>>,
      ): {
        id: null;
        added: false;
        reason: "limit" | "duplicate";
        pendingCount: number;
        limit: number;
        freeSlots: number;
        duplicateOf: string | null;
        duplicateSource: "pendente" | "historico" | "evitar" | "acompanhando" | null;
        message: string;
      } | null => {
        if (check.duplicate) {
          const sourceLabel = {
            pendente: "já está na pilha pendente",
            historico: "já foi respondida no histórico",
            evitar: "está na lista de evitar",
            acompanhando: "já está no Acompanhando",
          }[check.duplicate.source];
          return {
            id: null,
            added: false,
            reason: "duplicate",
            pendingCount: check.pendingCount,
            limit: check.limit,
            freeSlots: check.freeSlots,
            duplicateOf: check.duplicate.title,
            duplicateSource: check.duplicate.source,
            message: `Não adicionada: "${args.title}" é duplicata de "${check.duplicate.title}", que ${sourceLabel}.`,
          };
        }
        if (check.pendingCount >= check.limit) {
          return {
            id: null,
            added: false,
            reason: "limit",
            pendingCount: check.pendingCount,
            limit: check.limit,
            freeSlots: check.freeSlots,
            duplicateOf: null,
            duplicateSource: null,
            message: `Não adicionada: teto de ${check.limit} recomendações pendentes atingido (${check.pendingCount}/${check.limit}). Espaço só libera quando o usuário responder Quero, Já vi ou Não.`,
          };
        }
        return null;
      };

      const firstCheck = await checkPile();
      const firstRefusal = refusal(firstCheck);
      if (firstRefusal) return firstRefusal;

      const blobKey = args.imageUrl
        ? await fetchCoverToBlob(ctx, args.imageUrl)
        : null;

      // Reconferir depois de baixar a capa (o tempo de rede é a
      // janela em que outra publicação poderia encher a pilha ou
      // repetir o título): teto e duplicata valem na hora de gravar.
      const finalCheck = await checkPile();
      const finalRefusal = refusal(finalCheck);
      if (finalRefusal) return finalRefusal;

      const minSort = finalCheck.recs.reduce(
        (min, r) => Math.min(min, r.sort),
        0,
      );
      const [inserted] = await db
        .insert(schema.recommendations)
        .values({
          title: args.title,
          kind: args.kind,
          kicker: args.kicker || args.kind.toUpperCase(),
          why: args.why,
          sub: args.sub,
          imageBlobKey: blobKey,
          basedOn: args.basedOn ?? null,
          videoUrl: normalizeVideoUrl(args.videoUrl),
          videoLabel: args.videoLabel ?? null,
          sourceUrl: normalizeHttpsUrl(args.sourceUrl, "da fonte"),
          sourceLabel: args.sourceLabel ?? null,
          linkLabel: args.linkLabel ?? null,
          sort: minSort - 1,
        })
        .returning();
      if (!inserted) throw new Error("addRecommendation: insert returned no rows");
      ctx.invalidateQueries();
      const pendingCount = finalCheck.pendingCount + 1;
      return {
        id: inserted.id,
        added: true,
        reason: "added" as const,
        pendingCount,
        limit: finalCheck.limit,
        freeSlots: Math.max(0, finalCheck.limit - pendingCount),
        duplicateOf: null,
        duplicateSource: null,
        message: `Adicionada à pilha do Para você (${pendingCount}/${finalCheck.limit} pendentes).`,
      };
    },
  }),

  addBacklogItem: defineAction({
    description:
      "The agent adds a title to the user's base (state 0 quero, 1 jogando/assistindo, 2 já vi/zerei, 3 quero descobrir mais/acompanhando). imageUrl is fetched into owned storage. If the title is already in the base nothing changes (added:false) — use updateCover to complete its cover art.",
    request: z.object({
      title: z.string().trim().min(1).max(120),
      sub: z.string().trim().max(180).default(""),
      kind: kindSchema,
      state: z.number().int().min(0).max(3).default(0),
      imageUrl: z.string().url().max(2000).optional(),
    }),
    response: z.object({ id: z.number(), added: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select()
        .from(schema.backlogItems)
        .where(eq(schema.backlogItems.title, args.title));
      const found = existing[0];
      if (found && !found.deletedAt) return { id: found.id, added: false };
      if (found) {
        await db
          .update(schema.backlogItems)
          .set({
            deletedAt: null,
            state: args.state,
            sub: args.sub || found.sub,
            completedAt: args.state === 2 ? new Date() : null,
          })
          .where(eq(schema.backlogItems.id, found.id));
        await ensureTasteBase(ctx, args.title, args.kind);
        ctx.invalidateQueries();
        return { id: found.id, added: true };
      }
      const blobKey = args.imageUrl
        ? await fetchCoverToBlob(ctx, args.imageUrl)
        : null;
      const all = await db.select().from(schema.backlogItems);
      const [inserted] = await db
        .insert(schema.backlogItems)
        .values({
          title: args.title,
          sub: args.sub,
          kind: args.kind,
          imageBlobKey: blobKey,
          state: args.state,
          sort: all.length + 1,
          completedAt: args.state === 2 ? new Date() : null,
        })
        .returning();
      if (!inserted) throw new Error("addBacklogItem: insert returned no rows");
      await ensureTasteBase(ctx, args.title, args.kind);
      ctx.invalidateQueries();
      return { id: inserted.id, added: true };
    },
  }),

  updateCover: defineAction({
    description:
      "The agent completes the official cover art of a title already in the user's base (what they add manually enters without a cover): identify the item by id or exact title, pass an https imageUrl and the bytes are fetched into owned storage. Only the cover changes — state, note, points/completion and the taste-base record are untouched, and nothing is duplicated. Check getTasteBase.semCapa for what still needs a cover.",
    request: z
      .object({
        id: z.number().int().positive().optional(),
        title: z.string().trim().min(1).max(120).optional(),
        imageUrl: z.string().url().max(2000),
      })
      .refine((args) => args.id !== undefined || args.title !== undefined, {
        message: "Informe o id ou o título do item.",
      }),
    response: z.object({
      updated: z.boolean(),
      id: z.number().nullable(),
      title: z.string().nullable(),
      matched: z.number(),
      reason: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows =
        args.id !== undefined
          ? await db
              .select()
              .from(schema.backlogItems)
              .where(eq(schema.backlogItems.id, args.id))
          : await db
              .select()
              .from(schema.backlogItems)
              .where(eq(schema.backlogItems.title, args.title ?? ""));
      const alive = rows.filter((row) => !row.deletedAt);
      const first = alive[0];
      if (!first) {
        return {
          updated: false,
          id: null,
          title: args.title ?? null,
          matched: 0,
          reason: "Item não encontrado na base.",
        };
      }
      const cover = await fetchCover(ctx, args.imageUrl);
      const blobKey = cover.key;
      if (!blobKey) {
        return {
          updated: false,
          id: first.id,
          title: first.title,
          matched: alive.length,
          reason: `${cover.reason ?? "Não consegui baixar a imagem dessa URL."} A capa atual foi mantida.`,
        };
      }
      // Only the cover column changes: state, sub/note, completedAt
      // (points) and the taste-pick record stay exactly as they are.
      for (const row of alive) {
        await db
          .update(schema.backlogItems)
          .set({ imageBlobKey: blobKey })
          .where(eq(schema.backlogItems.id, row.id));
      }
      ctx.invalidateQueries();
      return {
        updated: true,
        id: first.id,
        title: first.title,
        matched: alive.length,
        reason: null,
      };
    },
  }),

  updateCardLinks: defineAction({
    description:
      "The agent completes or fixes the links of an existing feed card or recommendation (identify by kind + id or exact title): sourceUrl/sourceLabel/linkLabel for the article/guide/post behind it and videoUrl/videoLabel for its trailer/teaser. Only link columns change — text, cover, reaction, answer and expiry stay exactly as they are. Use it whenever a card mentions a trailer/teaser/guide but has no video or source link (getTasteBase.semLink lists them). PT-BR FIRST (the user's standing rule): links, teasers, trailers and YouTube videos must prioritize Brazilian Portuguese sources/videos; use English only when no PT-BR option exists (they translate in the browser if needed). Do not retroactively swap existing English links without a verified PT-BR equivalent.",
    request: z
      .object({
        kind: z.enum(["feed", "recommendation"]),
        id: z.number().int().positive().optional(),
        title: z.string().trim().min(1).max(160).optional(),
        sourceUrl: z.string().url().max(2000).optional(),
        sourceLabel: z.string().trim().max(80).optional(),
        linkLabel: z.string().trim().max(80).optional(),
        videoUrl: z.string().url().max(2000).optional(),
        videoLabel: z.string().trim().max(60).optional(),
      })
      .refine((args) => args.id !== undefined || args.title !== undefined, {
        message: "Informe o id ou o título do cartão.",
      })
      .refine(
        (args) =>
          args.sourceUrl !== undefined || args.videoUrl !== undefined,
        { message: "Informe sourceUrl e/ou videoUrl." },
      ),
    response: z.object({
      updated: z.boolean(),
      matched: z.number(),
      title: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const patch: {
        sourceUrl?: string | null;
        sourceLabel?: string | null;
        linkLabel?: string | null;
        videoUrl?: string | null;
        videoLabel?: string | null;
      } = {};
      if (args.sourceUrl !== undefined) {
        patch.sourceUrl = normalizeHttpsUrl(args.sourceUrl, "da fonte");
        if (args.sourceLabel !== undefined) patch.sourceLabel = args.sourceLabel;
        if (args.linkLabel !== undefined) patch.linkLabel = args.linkLabel;
      }
      if (args.videoUrl !== undefined) {
        patch.videoUrl = normalizeVideoUrl(args.videoUrl);
        if (args.videoLabel !== undefined) patch.videoLabel = args.videoLabel;
      }
      if (args.kind === "feed") {
        const rows =
          args.id !== undefined
            ? await db
                .select()
                .from(schema.feedCards)
                .where(eq(schema.feedCards.id, args.id))
            : await db
                .select()
                .from(schema.feedCards)
                .where(eq(schema.feedCards.title, args.title ?? ""));
        for (const row of rows) {
          await db
            .update(schema.feedCards)
            .set(patch)
            .where(eq(schema.feedCards.id, row.id));
        }
        ctx.invalidateQueries();
        return {
          updated: rows.length > 0,
          matched: rows.length,
          title: rows[0]?.title ?? args.title ?? null,
        };
      }
      const rows =
        args.id !== undefined
          ? await db
              .select()
              .from(schema.recommendations)
              .where(eq(schema.recommendations.id, args.id))
          : await db
              .select()
              .from(schema.recommendations)
              .where(eq(schema.recommendations.title, args.title ?? ""));
      for (const row of rows) {
        await db
          .update(schema.recommendations)
          .set(patch)
          .where(eq(schema.recommendations.id, row.id));
      }
      ctx.invalidateQueries();
      return {
        updated: rows.length > 0,
        matched: rows.length,
        title: rows[0]?.title ?? args.title ?? null,
      };
    },
  }),

  updateCardCover: defineAction({
    description:
      "The agent replaces the cover image of an existing feed card or recommendation (identify by kind + id or exact title) with a higher-resolution official art: pass an https imageUrl and the bytes are fetched into owned storage. Only the image changes — text, links, reaction, answer and expiry stay exactly as they are. Use it when a card entered with a tiny/blurry thumbnail (a blurry thumbnail card looks broken in the feed) or without an image: the art must be at least 640px on the long edge and 320px on the short edge, undersized images are rejected with the reason and the current image is kept.",
    request: z
      .object({
        kind: z.enum(["feed", "recommendation"]),
        id: z.number().int().positive().optional(),
        title: z.string().trim().min(1).max(160).optional(),
        imageUrl: z.string().url().max(2000),
      })
      .refine((args) => args.id !== undefined || args.title !== undefined, {
        message: "Informe o id ou o título do cartão.",
      }),
    response: z.object({
      updated: z.boolean(),
      matched: z.number(),
      title: z.string().nullable(),
      reason: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const cover = await fetchCover(ctx, args.imageUrl);
      if (!cover.key) {
        return {
          updated: false,
          matched: 0,
          title: args.title ?? null,
          reason: `${cover.reason ?? "Não consegui baixar a imagem dessa URL."} A imagem atual foi mantida.`,
        };
      }
      if (args.kind === "feed") {
        const rows =
          args.id !== undefined
            ? await db
                .select()
                .from(schema.feedCards)
                .where(eq(schema.feedCards.id, args.id))
            : await db
                .select()
                .from(schema.feedCards)
                .where(eq(schema.feedCards.title, args.title ?? ""));
        for (const row of rows) {
          await db
            .update(schema.feedCards)
            .set({ imageBlobKey: cover.key, imageKey: null })
            .where(eq(schema.feedCards.id, row.id));
        }
        ctx.invalidateQueries();
        return {
          updated: rows.length > 0,
          matched: rows.length,
          title: rows[0]?.title ?? args.title ?? null,
          reason: rows.length > 0 ? null : "Cartão não encontrado no feed.",
        };
      }
      const rows =
        args.id !== undefined
          ? await db
              .select()
              .from(schema.recommendations)
              .where(eq(schema.recommendations.id, args.id))
          : await db
              .select()
              .from(schema.recommendations)
              .where(eq(schema.recommendations.title, args.title ?? ""));
      for (const row of rows) {
        await db
          .update(schema.recommendations)
          .set({ imageBlobKey: cover.key, imageKey: null })
          .where(eq(schema.recommendations.id, row.id));
      }
      ctx.invalidateQueries();
      return {
        updated: rows.length > 0,
        matched: rows.length,
        title: rows[0]?.title ?? args.title ?? null,
        reason:
          rows.length > 0 ? null : "Recomendação não encontrada.",
      };
    },
  }),

  backfillCardLinks: defineAction({
    description:
      "Legacy compatibility no-op. In the original deployment this was a one-time repair that filled source/video links on known cards; that personal content is not part of this exported copy, so it updates nothing and returns zero counts. Use updateCardLinks to fix links on individual cards.",
    request: z.object({}),
    response: z.object({ feedUpdated: z.number(), recsUpdated: z.number() }),
    async handler() {
      return { feedUpdated: 0, recsUpdated: 0 };
    },
  }),

  hojeAction: defineAction({
    description:
      "The user decides on a card in the Hoje tab (the deck of feed cards happening today): vou (Vou ver/fazer/jogar — title moves to jogando/assistindo unless already concluded), dispensar (leaves today's deck only; the feed card is untouched and no dislike signal is recorded) or lista (adicionar ao backlog/lista as quero, keeping the current state if already in their base). The decision is remembered for the rest of the day (app time zone) so the card leaves the deck.",
    request: z.object({
      feedCardId: z.number().int().positive(),
      action: z.enum(["vou", "dispensar", "lista"]),
    }),
    response: z.object({
      ok: z.boolean(),
      title: z.string(),
      kind: z.string(),
      action: z.string(),
      added: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const cards = await db
        .select()
        .from(schema.feedCards)
        .where(eq(schema.feedCards.id, args.feedCardId));
      const card = cards[0];
      if (!card) throw new Error("Cartão não encontrado.");
      const title = card.backlogTitle ?? card.title;
      const kind = card.backlogKind ?? "jogo";
      const now = new Date();
      await db
        .update(schema.feedCards)
        .set({
          hojeAction: args.action,
          hojeActionDate: appDateKey(now),
          seen: 1,
          interactedAt:
            args.action === "dispensar" ? card.interactedAt : now,
        })
        .where(eq(schema.feedCards.id, card.id));
      let added = false;
      if (args.action !== "dispensar") {
        const existing = await db
          .select()
          .from(schema.backlogItems)
          .where(eq(schema.backlogItems.title, title));
        const found = existing[0];
        if (found) {
          if (args.action === "vou" && found.state !== 2) {
            await db
              .update(schema.backlogItems)
              .set({ state: 1, deletedAt: null })
              .where(eq(schema.backlogItems.id, found.id));
          } else if (found.deletedAt) {
            await db
              .update(schema.backlogItems)
              .set({
                state: args.action === "vou" ? 1 : 0,
                deletedAt: null,
              })
              .where(eq(schema.backlogItems.id, found.id));
          }
        } else {
          const all = await db.select().from(schema.backlogItems);
          const minSort = all.reduce((min, b) => Math.min(min, b.sort), 0);
          await db.insert(schema.backlogItems).values({
            title,
            sub: card.backlogSub ?? card.sub,
            kind,
            imageKey: card.imageKey,
            imageBlobKey: card.imageBlobKey,
            state: args.action === "vou" ? 1 : 0,
            sort: minSort - 1,
          });
          added = true;
        }
        await ensureTasteBase(ctx, title, kind);
      }
      ctx.invalidateQueries();
      return { ok: true, title, kind, action: args.action, added };
    },
  }),

  setCardEventDate: defineAction({
    description:
      "The agent sets (or clears, with eventAt null) the happening date of an existing feed card (by id or exact title): launch/episode/session/event day. This is what puts the card in the Hoje tab on that day (app time zone) — Hoje is a cut of the feed with only what happens today, liked/interacted or not, out only if disliked. Setting a today/future date also un-archives the card and extends its expiry past the event day so a ticket announced early is still there on the day. getTasteBase.semDataEvento lists active cards still missing a date — classify each from its source, never guess a date. Exception: an advance 'compromisso' reminder (from the user's Acompanhando note) is undated on purpose — it expires in 24h and must not prevail until the commitment day, so future-dating it is refused; the day-of card is a new compromisso card dated that day.",
    request: z
      .object({
        id: z.number().int().positive().optional(),
        title: z.string().trim().min(1).max(160).optional(),
        eventAt: z.string().datetime().nullable(),
      })
      .refine((args) => args.id !== undefined || args.title !== undefined, {
        message: "Informe o id ou o título do cartão.",
      }),
    response: z.object({
      updated: z.boolean(),
      matched: z.number(),
      title: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows =
        args.id !== undefined
          ? await db
              .select()
              .from(schema.feedCards)
              .where(eq(schema.feedCards.id, args.id))
          : await db
              .select()
              .from(schema.feedCards)
              .where(eq(schema.feedCards.title, args.title ?? ""));
      const eventAt = args.eventAt ? new Date(args.eventAt) : null;
      const todayKey = appDateKey(new Date());
      let updatedCount = 0;
      for (const row of rows) {
        if (
          row.category === "compromisso" &&
          eventAt &&
          appDateKey(eventAt) > todayKey
        ) {
          // Aviso antecipado de compromisso não ganha data futura:
          // ele expira em 24h, sem prevalecer até o dia.
          continue;
        }
        updatedCount += 1;
        const patch: {
          eventAt: Date | null;
          expiresAt?: Date;
          archivedAt?: Date | null;
        } = { eventAt };
        if (eventAt) {
          const minExpiry = new Date(eventAt.getTime() + DAY_MS);
          if (!row.expiresAt || row.expiresAt.getTime() < minExpiry.getTime())
            patch.expiresAt = minExpiry;
          if (appDateKey(eventAt) >= todayKey) patch.archivedAt = null;
        }
        await db
          .update(schema.feedCards)
          .set(patch)
          .where(eq(schema.feedCards.id, row.id));
      }
      ctx.invalidateQueries();
      return {
        updated: updatedCount > 0,
        matched: rows.length,
        title: rows[0]?.title ?? args.title ?? null,
      };
    },
  }),

  addReminder: defineAction({
    description:
      "Legacy shim kept for older cycles: a Hoje reminder is now just a feed card with eventAt — Hoje is a cut of the feed (only what happens today in the app time zone, out only if disliked), there is no separate reminder list and no draw/sorteio. Prefer addFeedCard with eventAt + source. This creates that dated feed card from the reminder fields (dueAt becomes eventAt; without dueAt the card is feed-only). PT-BR FIRST for links/videos.",
    request: z.object({
      title: z.string().trim().min(1).max(120),
      kind: kindSchema,
      type: reminderTypeSchema,
      headline: z.string().trim().min(1).max(160),
      detail: z.string().trim().max(400).default(""),
      dueAt: z.string().datetime().optional(),
      sourceLabel: z.string().trim().max(80).optional(),
      sourceUrl: z.string().url().max(2000).optional(),
      checkedAt: z.string().datetime().optional(),
      imageUrl: z.string().url().max(2000).optional(),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      if (
        (args.type === "promocao" || args.type === "disponibilidade") &&
        !args.sourceUrl
      ) {
        throw new Error(
          "Promoção/disponibilidade só entra com fonte (sourceUrl) e prazo.",
        );
      }
      const db = ctx.db<typeof schema>();
      const blobKey = args.imageUrl
        ? await fetchCoverToBlob(ctx, args.imageUrl)
        : null;
      const existing = await db.select().from(schema.feedCards);
      const dupe = existing.find(
        (c) =>
          !c.archivedAt &&
          (c.backlogTitle === args.title || c.title === args.headline),
      );
      const eventAt = args.dueAt ? new Date(args.dueAt) : null;
      if (dupe) {
        if (eventAt && !dupe.eventAt) {
          await db
            .update(schema.feedCards)
            .set({
              eventAt,
              expiresAt: new Date(
                Math.max(
                  dupe.expiresAt?.getTime() ?? 0,
                  eventAt.getTime() + DAY_MS,
                ),
              ),
            })
            .where(eq(schema.feedCards.id, dupe.id));
        }
        ctx.invalidateQueries();
        return { id: dupe.id };
      }
      const minSort = existing.reduce((min, c) => Math.min(min, c.sort), 0);
      const [inserted] = await db
        .insert(schema.feedCards)
        .values({
          slug: `card-${Date.now()}`,
          kicker: args.title.toUpperCase(),
          ago: "",
          title: args.headline,
          status: "",
          amber: 1,
          sub: args.detail,
          imageBlobKey: blobKey,
          text1: args.detail,
          backlogTitle: args.title,
          backlogKind: args.kind,
          topicTitle: args.title,
          category: args.type === "lancamento" ? "lancamento" : "novidade",
          sourceUrl: normalizeHttpsUrl(args.sourceUrl, "da fonte"),
          sourceLabel: args.sourceLabel ?? null,
          linkLabel: "Ler a notícia completa",
          eventAt,
          expiresAt: new Date(
            Math.max(Date.now() + DAY_MS, (eventAt?.getTime() ?? 0) + DAY_MS),
          ),
          seen: 0,
          sort: minSort - 1,
        })
        .returning();
      if (!inserted) throw new Error("addReminder: insert returned no rows");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  dismissNotice: defineAction({
    description: "The user dismisses one notice from the bell/strip.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.notices).where(eq(schema.notices.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getTasteBase: defineAction({
    description:
      "The agent reads the user's taste base to feed the hub: titles they added/follow by state (quero, jogando/assistindo, já vi/zerei, quero descobrir mais), taste picks, their MANUAL INTEREST TAGS per track (interesses: 'quero-mais' = recommend branching from that tag itself, without depending on a title in Acompanhando — set addRecommendation basedOn to the tag; 'evitar' = do not recommend that in that track), their AVOID LIST (listaEvitar: titles they swiped Não in the Para você deck — never recommend that title or related again), answered recommendations, their like/dislike reactions (including dislike signals kept after the card expired — never bring that or related again; a card that expired untouched left NO signal, so the same topic may return), the cards in today's Hoje deck and active feed cards still missing a happening date (semDataEvento). Learn from reactions: liked → bring more of that; disliked → bring less. NOTAS (the user's rule, read them EVERY update): notas lists what they wrote on their Acompanhando titles (motivo da adição, estado da vida real — 'comprei ingresso pra sexta', 'comprei o jogo, já tô jogando'). The feed is built from agent updates AND from these notes; recommendations branch from the Acompanhando (with the note's motive as taste context), not only from feed interactions. A note with a dated commitment of theirs becomes compromisso feed cards: days before, an advance reminder ('faltam X dias…') with NO eventAt so it expires in 24h and does not prevail until the day; on the day, a new 'hoje é o dia' card WITH eventAt on that day so it falls into Hoje. feedRecente lists the active feed cards — check it before posting so the same compromisso reminder does not repeat the same day. Only act on a clear commitment they recorded; never invent one from a news-derived sub. PARA VOCÊ CAP (hard, server-enforced): paraVoce reports pendentes/limite (50)/vagasLivres and recomendacoesPendentes lists what is already waiting undecided — publish at most vagasLivres new recommendations, never into a full pile; addRecommendation refuses beyond 50 pending (added:false, reason:'limit') and refuses normalized-title+kind duplicates against the pending pile, answered history, avoid list and Acompanhando (added:false, reason:'duplicate', edition suffixes/accents/punctuation variants count as the same title). A slot only frees when the user answers Quero/Já vi/Não, not on a heart reaction. Branch from this: addRecommendation (basedOn, videoUrl trailer when there is one) and addFeedCard (topicTitle, category, REQUIRED sourceUrl/sourceLabel with the exact article/guide/post — except category 'compromisso', which comes from their note and needs no external source — videoUrl whenever a trailer/teaser/promo video exists; eventAt with the exact happening date whenever there is one — launch/episode/session/event/promo deadline). HOJE is a cut of the feed: only cards whose eventAt is today (app time zone) appear there, interacted/liked or not, out only if disliked; there is no separate reminder list and no sorteio/draw. A dated card does not expire before its event day; other feed cards expire in 24h; only the hub bell announces new cards, never chat. semCapa lists base items still without cover art — complete each with updateCover (id or title + official imageUrl). semLink lists feed cards/recommendations still missing a source link (or mentioning trailer/teaser/promo without a video) — complete each with updateCardLinks. Card images must be real cover resolution (official key art/poster, at least 640px long edge — never a thumbnail; undersized uploads are rejected): if a feed/recommendation card looks blurry or has no image, replace it with updateCardCover. semDataEvento lists active feed cards with no eventAt — classify each from its source with setCardEventDate (never guess a date; leave null when the news has no happening date). PT-BR FIRST (the user's standing rule): links, teasers, trailers and YouTube videos must prioritize Brazilian Portuguese sources/videos; use English only when no PT-BR option exists (they translate in the browser if needed).",
    request: z.object({}),
    response: z.object({
      quero: z.array(z.object({ id: z.number(), title: z.string(), kind: z.string(), sub: z.string(), hasCover: z.boolean() })),
      emAndamento: z.array(z.object({ id: z.number(), title: z.string(), kind: z.string(), sub: z.string(), hasCover: z.boolean() })),
      jaVi: z.array(z.object({ id: z.number(), title: z.string(), kind: z.string(), sub: z.string(), hasCover: z.boolean() })),
      descobrirMais: z.array(z.object({ id: z.number(), title: z.string(), kind: z.string(), sub: z.string(), hasCover: z.boolean() })),
      // Notas que o usuário escreveu nos títulos do Acompanhando —
      // fonte ativa do feed (compromisso com data vira aviso) e
      // contexto de gosto pras recomendações.
      notas: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          kind: z.string(),
          state: z.number(),
          note: z.string(),
        }),
      ),
      // Cartões ativos do feed, pra não repetir aviso de compromisso
      // no mesmo dia.
      feedRecente: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          topicTitle: z.string().nullable(),
          category: z.string(),
          eventAt: z.string().nullable(),
          createdAt: z.string(),
        }),
      ),
      semCapa: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          kind: z.string(),
          state: z.number(),
        }),
      ),
      interesses: z.array(
        z.object({
          id: z.number(),
          kind: z.string(),
          tag: z.string(),
          polarity: z.string(),
        }),
      ),
      listaEvitar: z.array(
        z.object({
          title: z.string(),
          kind: z.string(),
          basedOn: z.string().nullable(),
        }),
      ),
      tastePicks: z.array(
        z.object({ title: z.string(), kind: z.string(), tags: z.array(z.string()), source: z.string() }),
      ),
      answeredRecommendations: z.array(
        z.object({ title: z.string(), kind: z.string(), answer: z.string(), basedOn: z.string().nullable() }),
      ),
      // Teto da pilha do Para você pro ciclo saber o espaço livre
      // sem contar na mão: pendentes sem decisão, limite (50) e
      // vagas. Vaga só libera com Quero/Já vi/Não dele.
      paraVoce: z.object({
        pendentes: z.number(),
        limite: z.number(),
        vagasLivres: z.number(),
      }),
      // O que já está na pilha esperando decisão — não repetir.
      recomendacoesPendentes: z.array(
        z.object({
          title: z.string(),
          kind: z.string(),
          basedOn: z.string().nullable(),
        }),
      ),
      feedTopics: z.array(z.string()),
      semLink: z.array(
        z.object({
          kind: z.string(),
          id: z.number(),
          title: z.string(),
          hasSource: z.boolean(),
          hasVideo: z.boolean(),
        }),
      ),
      hoje: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          topicTitle: z.string().nullable(),
          category: z.string(),
          eventAt: z.string(),
        }),
      ),
      semDataEvento: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          topicTitle: z.string().nullable(),
          category: z.string(),
        }),
      ),
      reactions: z.object({
        feed: z.array(
          z.object({
            title: z.string(),
            topicTitle: z.string().nullable(),
            category: z.string(),
            reaction: z.string(),
          }),
        ),
        recommendations: z.array(
          z.object({
            title: z.string(),
            kind: z.string(),
            basedOn: z.string().nullable(),
            reaction: z.string(),
          }),
        ),
      }),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      await expireAndArchive(ctx);
      const [allBacklog, picks, recs, feed, signals, profile, interests, avoided] =
        await Promise.all([
          db.select().from(schema.backlogItems).orderBy(asc(schema.backlogItems.sort), asc(schema.backlogItems.id)),
          db.select().from(schema.tastePicks).orderBy(asc(schema.tastePicks.id)),
          db.select().from(schema.recommendations),
          db.select().from(schema.feedCards),
          db.select().from(schema.feedSignals),
          ensureProfile(ctx),
          db.select().from(schema.manualInterests).orderBy(asc(schema.manualInterests.id)),
          db.select().from(schema.avoidedTitles).orderBy(asc(schema.avoidedTitles.id)),
        ]);
      const backlog = allBacklog.filter((b) => !b.deletedAt);
      void profile;
      const todayKey = appDateKey(new Date());
      const hasCover = (b: (typeof backlog)[number]) =>
        Boolean(b.imageKey || b.imageBlobKey);
      const slim = (state: number) =>
        backlog
          .filter((b) => b.state === state)
          .map((b) => ({
            id: b.id,
            title: b.title,
            kind: b.kind,
            sub: b.sub,
            hasCover: hasCover(b),
          }));
      const recLimit = recommendationLimitInfo(recs);
      const boilerplate = new Set([
        "adicionado por ti",
        "quero descobrir mais · adicionado por ti",
      ]);
      return {
        quero: slim(0),
        emAndamento: slim(1),
        jaVi: slim(2),
        descobrirMais: slim(3),
        notas: backlog
          .filter((b) => b.sub.trim() && !boilerplate.has(b.sub.trim()))
          .map((b) => ({
            id: b.id,
            title: b.title,
            kind: b.kind,
            state: b.state,
            note: b.sub,
          })),
        feedRecente: feed
          .filter((f) => !f.archivedAt)
          .map((f) => ({
            id: f.id,
            title: f.title,
            topicTitle: f.topicTitle,
            category: f.category ?? "novidade",
            eventAt: f.eventAt ? f.eventAt.toISOString() : null,
            createdAt: f.createdAt.toISOString(),
          })),
        semCapa: backlog
          .filter((b) => !hasCover(b))
          .map((b) => ({
            id: b.id,
            title: b.title,
            kind: b.kind,
            state: b.state,
          })),
        interesses: interests.map((interest) => ({
          id: interest.id,
          kind: interest.kind,
          tag: interest.tag,
          polarity: interest.polarity,
        })),
        listaEvitar: avoided.map((row) => ({
          title: row.title,
          kind: row.kind,
          basedOn: row.basedOn,
        })),
        tastePicks: picks.map((pick) => ({
          title: pick.title,
          kind: pick.kind,
          tags: parseJsonArray(pick.tags).filter((t): t is string => typeof t === "string"),
          source: pick.source,
        })),
        answeredRecommendations: recs
          .filter((r) => r.answer)
          .map((r) => ({
            title: r.title,
            kind: r.kind,
            answer: r.answer ?? "",
            basedOn: r.basedOn,
          })),
        paraVoce: {
          pendentes: recLimit.pendingCount,
          limite: recLimit.limit,
          vagasLivres: recLimit.freeSlots,
        },
        recomendacoesPendentes: recs
          .filter((r) => !r.answer && !r.archivedAt)
          .map((r) => ({
            title: r.title,
            kind: r.kind,
            basedOn: r.basedOn,
          })),
        feedTopics: Array.from(
          new Set(feed.map((f) => f.topicTitle ?? f.backlogTitle ?? f.title)),
        ),
        semLink: [
          ...feed
            .filter(
              (f) =>
                // compromisso nasce da nota do usuário: sem fonte
                // externa pra completar.
                f.category !== "compromisso" &&
                (!f.sourceUrl ||
                  (!f.videoUrl &&
                    /trailer|teaser|promo|vídeo|video/i.test(
                      `${f.kicker} ${f.title} ${f.sub}`,
                    ))),
            )
            .map((f) => ({
              kind: "feed",
              id: f.id,
              title: f.title,
              hasSource: Boolean(f.sourceUrl),
              hasVideo: Boolean(f.videoUrl),
            })),
          ...recs
            .filter((r) => !r.archivedAt && !r.sourceUrl && !r.videoUrl)
            .map((r) => ({
              kind: "recommendation",
              id: r.id,
              title: r.title,
              hasSource: Boolean(r.sourceUrl),
              hasVideo: Boolean(r.videoUrl),
            })),
        ],
        hoje: feed
          .filter(
            (f) =>
              !f.archivedAt &&
              f.reaction !== "dislike" &&
              f.eventAt !== null &&
              appDateKey(f.eventAt) === todayKey &&
              f.hojeActionDate !== todayKey,
          )
          .map((f) => ({
            id: f.id,
            title: f.title,
            topicTitle: f.topicTitle,
            category: f.category ?? "novidade",
            eventAt: (f.eventAt as Date).toISOString(),
          })),
        semDataEvento: feed
          // aviso antecipado de compromisso é sem data de propósito:
          // expira em 24h e não prevalece até o dia do compromisso.
          .filter(
            (f) =>
              !f.archivedAt &&
              f.eventAt === null &&
              f.category !== "compromisso",
          )
          .map((f) => ({
            id: f.id,
            title: f.title,
            topicTitle: f.topicTitle,
            category: f.category ?? "novidade",
          })),
        reactions: {
          feed: [
            ...feed
              .filter((f) => f.reaction)
              .map((f) => ({
                title: f.title,
                topicTitle: f.topicTitle,
                category: f.category ?? "novidade",
                reaction: f.reaction ?? "",
              })),
            ...signals.map((signal) => ({
              title: signal.title,
              topicTitle: signal.topicTitle,
              category: signal.category,
              reaction: signal.reaction,
            })),
          ],
          recommendations: recs
            .filter((r) => r.reaction)
            .map((r) => ({
              title: r.title,
              kind: r.kind,
              basedOn: r.basedOn,
              reaction: r.reaction ?? "",
            })),
        },
      };
    },
  }),

  seedInitial: defineAction({
    description:
      "Ensures the generic initial profile exists and nothing else: this exported copy ships with no seed content (no feed cards, backlog items, recommendations or notices), so a fresh database starts empty and fills up from the user's own onboarding and interactions. Idempotent; never overwrites existing data.",
    request: z.object({}),
    response: z.object({ seeded: z.boolean() }),
    async handler(ctx) {
      await ensureProfile(ctx);
      return { seeded: false };
    },
  }),

} satisfies ActionsModule;
