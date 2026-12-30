// Hub — interface principal.
// Tudo que o usuário toca fica salvo no banco; um agente alimenta o
// hub pelas ações addFeedCard / addRecommendation / addBacklogItem.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

import gatoImg from "./assets/gato.png";
import gatoAvatarImg from "./assets/gato-avatar.png";

// Sem capas embutidas: arte de cartão/item vem de imageUrl (blob do
// servidor). imageKey é legado de catálogo e não resolve pra arte local
// neste export — o cartão mostra o título no lugar da capa.
const ASSETS: Record<string, string> = {};

// Fuso do app (relógio, aba Hoje, expiração): troque aqui e no servidor
// (APP_TIME_ZONE em server/src/actions.ts) pra adaptar a outro lugar.
const APP_TIME_ZONE = "America/Sao_Paulo";
const APP_TIME_ZONE_LABEL = "Brasília";

type State = ApiResponse<typeof api, "getState">;
type FeedCard = State["feed"][number];
type BacklogItem = State["backlog"][number];
type Recommendation = State["recommendations"][number];

// Fase 1 (fluidez invisível): toda ação confirma na tela na hora
// (atualização otimista sobre o estado em cache) e o servidor
// confirma atrás; se ele recusar, volta atrás pro retrato anterior.
// Os derivados (contagens, pontos, nível, não-vistos) são
// recalculados do mesmo jeito que o servidor faz, pra pílulas e
// títulos acompanharem o toque sem esperar a resposta.
const POINTS_BY_KIND: Record<string, number> = {
  jogo: 100,
  série: 80,
  anime: 60,
  filme: 40,
};

function withDerived(prev: State, patch: Partial<State>): State {
  const next = { ...prev, ...patch };
  const counts = { anime: 0, jogo: 0, filme: 0, serie: 0 };
  let points = 0;
  for (const item of next.backlog) {
    if (item.state !== 2) continue;
    if (item.kind === "anime") counts.anime += 1;
    else if (item.kind === "jogo") counts.jogo += 1;
    else if (item.kind === "filme") counts.filme += 1;
    else if (item.kind === "série") counts.serie += 1;
    points += POINTS_BY_KIND[item.kind] ?? 0;
  }
  const recommendationPendingCount = next.recommendations.filter(
    (r) => !r.answer,
  ).length;
  return {
    ...next,
    counts,
    points,
    level: Math.floor(Math.sqrt(points / 100)) + 1,
    unseenCount: next.feed.filter((f) => !f.seen).length,
    // teto da pilha do Para você acompanha o toque: decidir libera
    // vaga na hora, desfazer ocupa de volta
    recommendationPendingCount,
    recommendationFreeSlots: Math.max(
      0,
      next.recommendationLimit - recommendationPendingCount,
    ),
  };
}

// Espelha o ensureTasteBase do servidor: título que entra no
// Acompanhando entra também no perfil de gosto (se ainda não está).
// Id temporário negativo até o servidor confirmar e a recarga
// trazer o id de verdade; linhas temporárias não abrem edição.
function ensurePick(
  picks: State["tastePicks"],
  title: string,
  kind: string,
  tempId: () => number,
): State["tastePicks"] {
  return picks.some((p) => p.title === title)
    ? picks
    : [...picks, { id: tempId(), title, kind, tags: [], source: "adicionado" }];
}

// Upsert no Acompanhando pelo título, espelhando as ações do
// servidor: existente só muda de estado (e perde a remoção suave,
// que no cliente é simplesmente voltar pra lista); novo entra na
// frente com capa/sub vindos da origem. Itens não tocados mantêm a
// identidade, pras linhas memoizadas não redesenharem à toa.
function upsertBacklog(
  prev: State,
  fields: {
    title: string;
    kind: string;
    state: number;
    sub: string;
    imageKey: string | null;
    imageUrl: string | null;
  },
  tempId: () => number,
  options?: { keepExistingState?: boolean; keepIfDone?: boolean },
): { backlog: BacklogItem[]; added: boolean } {
  const existing = prev.backlog.find((b) => b.title === fields.title);
  if (existing) {
    const nextState =
      options?.keepExistingState ||
      (options?.keepIfDone && existing.state === 2)
        ? existing.state
        : fields.state;
    return {
      added: false,
      backlog: prev.backlog.map((b) =>
        b.id === existing.id && b.state !== nextState
          ? { ...b, state: nextState }
          : b,
      ),
    };
  }
  return {
    added: true,
    backlog: [
      {
        id: tempId(),
        title: fields.title,
        sub: fields.sub,
        kind: fields.kind,
        imageKey: fields.imageKey,
        imageUrl: fields.imageUrl,
        state: fields.state,
        createdAt: new Date().toISOString(),
      },
      ...prev.backlog,
    ],
  };
}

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

// Vídeo é link direto pra fora (YouTube), sem play embutido: no iPad o
// embed só jogava pro YouTube em duas etapas. URL de embed guardada
// vira a página normal do vídeo.
function videoHref(url: string): string {
  const id = youtubeId(url);
  return id ? `https://www.youtube.com/watch?v=${id}` : url;
}

function appTodayKey(): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      timeZone: APP_TIME_ZONE,
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function formatAppTime(iso: string | null): string | null {
  if (!iso) return null;
  try {
    return new Intl.DateTimeFormat("pt-BR", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: APP_TIME_ZONE,
    }).format(new Date(iso));
  } catch {
    return null;
  }
}

function appDateKeyOf(iso: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      timeZone: APP_TIME_ZONE,
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}

function hojeTimeLabel(card: FeedCard): string {
  if (!card.eventAt) return "hoje";
  const when = formatAppTime(card.eventAt);
  const past = Date.parse(card.eventAt) <= Date.now();
  return past ? `hoje · já rolou (${when})` : `hoje · ${when}`;
}

// Verbo do botão positivo conforme a circunstância: jogo é "Vou jogar",
// série/anime/filme é "Vou ver", e "Vou fazer" só quando faz sentido
// (evento, curiosidade ou easter egg datado pra hoje).
function vouLabel(card: FeedCard): string {
  if (card.category === "evento" || card.category === "curiosidade" || card.category === "easter-egg")
    return "Vou fazer";
  if ((card.backlogKind ?? "jogo") === "jogo") return "Vou jogar";
  return "Vou ver";
}

function acceptToast(title: string, kind: string): string {
  if (kind === "jogo") return `${title} marcado como jogando. Bom jogo!`;
  if (kind === "filme") return `${title} marcado como assistindo. Bom filme!`;
  return `${title} marcado como assistindo. Bom episódio!`;
}

// Estados de qualquer trilha: quero, jogando/assistindo, já vi/zerei e
// quero descobrir mais (acompanhando — alimenta feed e recomendações).
const STATES: Record<string, [string, string, string, string]> = {
  jogo: ["Quero jogar", "Jogando", "Zerei", "Quero descobrir mais"],
  anime: ["Quero assistir", "Assistindo", "Já vi", "Quero descobrir mais"],
  série: ["Quero assistir", "Assistindo", "Já vi", "Quero descobrir mais"],
  filme: ["Quero assistir", "Assistindo", "Já vi", "Quero descobrir mais"],
};
const STATES_SHORT: Record<string, [string, string, string, string]> = {
  jogo: ["Quero jogar", "Jogando", "Zerei", "Descobrir mais"],
  anime: ["Quero ver", "Assistindo", "Já vi", "Descobrir mais"],
  série: ["Quero ver", "Assistindo", "Já vi", "Descobrir mais"],
  filme: ["Quero ver", "Assistindo", "Já vi", "Descobrir mais"],
};
// Rótulos curtos da pílula/menu de estado por trilha.
const STATE_PILL_LABELS: Record<string, [string, string, string, string]> = {
  jogo: ["Quero jogar", "Jogando", "Zerei", "Descobrindo"],
  anime: ["Quero ver", "Assistindo", "Já vi", "Descobrindo"],
  série: ["Quero ver", "Assistindo", "Já vi", "Descobrindo"],
  filme: ["Quero ver", "Assistindo", "Já vi", "Descobrindo"],
};
type Kind = "jogo" | "anime" | "série" | "filme";
const KINDS: Array<{ value: Kind; label: string; plural: string }> = [
  { value: "jogo", label: "Jogo", plural: "Jogos" },
  { value: "anime", label: "Anime", plural: "Animes" },
  { value: "série", label: "Série", plural: "Séries" },
  { value: "filme", label: "Filme", plural: "Filmes" },
];
const CATEGORY_LABEL: Record<string, string> = {
  novidade: "Novidade",
  curiosidade: "Curiosidade",
  "easter-egg": "Easter egg",
  lancamento: "Lançamento",
  evento: "Evento",
  compromisso: "Compromisso",
};

// Filtro do Feed (pílula ao lado do Histórico): trilha E tipo.
// Tipo agrupa as categorias que já existem; compromisso só conta como
// lançamento quando é datado (o aviso antecipado, sem data, fica só
// em Tudo). Cartão sem tipo/trilha identificável aparece em Tudo e
// não some indevidamente.
type FeedTypeFilter = "tudo" | "novidades" | "curiosidades" | "lancamentos";
const FEED_TYPE_OPTIONS: Array<{ value: FeedTypeFilter; label: string }> = [
  { value: "tudo", label: "Tudo" },
  { value: "novidades", label: "Novidades" },
  { value: "curiosidades", label: "Curiosidades" },
  { value: "lancamentos", label: "Lançamentos" },
];
function feedCardType(card: FeedCard): FeedTypeFilter | null {
  switch (card.category) {
    case "novidade":
      return "novidades";
    case "curiosidade":
    case "easter-egg":
      return "curiosidades";
    case "lancamento":
    case "evento":
      return "lancamentos";
    case "compromisso":
      return card.eventAt ? "lancamentos" : null;
    default:
      return null;
  }
}

// Temas do fundo: onda de seda embaçada (escolhida na prévia
// previa-fundo-hub, com o embaçado do Hub — a prévia era nítida demais).
// Os quatro primeiros mantêm os índices já salvos; os demais diversificam
// (inclusive duotones, em que a onda mistura duas cores). Uma cor manda
// em tudo: fundo, botão principal e a luz dele, interruptores, pílulas,
// links e foco acompanham o tema junto.
type Rgb = [number, number, number];
type WaveTheme = {
  name: string;
  accent: string;
  accent2: string;
  bright: string;
  on: string;
  deep: Rgb;
  deep2: Rgb;
  c1: Rgb;
  c2: Rgb;
  c3: Rgb;
};
const THEMES: WaveTheme[] = [
  { name: "Teal Wave", accent: "#12bd8a", accent2: "#0e9c7c", bright: "#5eead4", on: "#03211c",
    deep: [4, 22, 20], deep2: [2, 10, 12], c1: [45, 212, 191], c2: [14, 165, 164], c3: [153, 246, 228] },
  { name: "Blue Wave", accent: "#0a84ff", accent2: "#2563eb", bright: "#7dd3fc", on: "#ffffff",
    deep: [6, 20, 42], deep2: [3, 9, 22], c1: [56, 189, 248], c2: [37, 99, 235], c3: [186, 230, 253] },
  { name: "Violet Wave", accent: "#7d5cff", accent2: "#6d28d9", bright: "#c4b5fd", on: "#ffffff",
    deep: [20, 10, 40], deep2: [8, 4, 20], c1: [167, 139, 250], c2: [124, 58, 237], c3: [221, 214, 254] },
  { name: "Ember Wave", accent: "#ff7a1a", accent2: "#ea580c", bright: "#fdba74", on: "#331304",
    deep: [36, 16, 6], deep2: [16, 7, 3], c1: [251, 146, 60], c2: [220, 68, 38], c3: [254, 215, 170] },
  { name: "Magenta Wave", accent: "#ec4899", accent2: "#be185d", bright: "#f9a8d4", on: "#ffffff",
    deep: [38, 8, 28], deep2: [18, 3, 14], c1: [236, 72, 153], c2: [168, 85, 247], c3: [251, 207, 232] },
  { name: "Golden Wave", accent: "#eab308", accent2: "#ca8a04", bright: "#fde68a", on: "#332200",
    deep: [36, 28, 4], deep2: [16, 12, 2], c1: [234, 179, 8], c2: [217, 119, 6], c3: [254, 243, 199] },
  { name: "Lime Wave", accent: "#84cc16", accent2: "#65a30d", bright: "#bef264", on: "#1a2e05",
    deep: [22, 34, 6], deep2: [9, 16, 3], c1: [132, 204, 22], c2: [34, 197, 94], c3: [217, 249, 157] },
  { name: "Ruby Wave", accent: "#e11d48", accent2: "#be123c", bright: "#fda4af", on: "#ffffff",
    deep: [40, 6, 16], deep2: [18, 2, 8], c1: [225, 29, 72], c2: [185, 28, 28], c3: [254, 205, 211] },
  { name: "Cyan Wave", accent: "#06b6d4", accent2: "#0891b2", bright: "#67e8f9", on: "#04222b",
    deep: [4, 32, 40], deep2: [2, 14, 20], c1: [6, 182, 212], c2: [59, 130, 246], c3: [165, 243, 252] },
  { name: "Sunset Wave", accent: "#ff6b4a", accent2: "#e84393", bright: "#ffb59e", on: "#38110a",
    deep: [42, 14, 20], deep2: [20, 6, 12], c1: [249, 115, 22], c2: [236, 72, 153], c3: [255, 213, 179] },
  { name: "Forest Wave", accent: "#22c55e", accent2: "#15803d", bright: "#86efac", on: "#052e16",
    deep: [6, 32, 18], deep2: [3, 16, 9], c1: [34, 197, 94], c2: [20, 184, 166], c3: [187, 247, 208] },
  { name: "Ultraviolet Wave", accent: "#6366f1", accent2: "#4338ca", bright: "#a5b4fc", on: "#ffffff",
    deep: [16, 14, 48], deep2: [7, 6, 24], c1: [99, 102, 241], c2: [217, 70, 239], c3: [224, 231, 255] },
];

// Faixas e títulos fechados no desenho do produto: 1–5, 6–9, 10–20, 21–35,
// 36–49, 50–100, 100+. O broche de cada título vem depois; até lá o
// avatar de todos é o gato tigrado.
const RANGES: Array<{ min: number; label: string }> = [
  { min: 1, label: "1 a 5" },
  { min: 6, label: "6 a 9" },
  { min: 10, label: "10 a 20" },
  { min: 21, label: "21 a 35" },
  { min: 36, label: "36 a 49" },
  { min: 50, label: "50 a 100" },
  { min: 101, label: "100+" },
];

const TRACKS = [
  {
    key: "anime",
    label: "Animes assistidos",
    titles: [
      "Gato Ninja da Aldeia da Folha",
      "Gato Ninja das Sombras",
      "Gato Ninja Supremo",
      "Gato Sannin Lendário",
      "Gato Hokage",
      "Deus Shinobi",
      "Lenda Eterna da Aldeia",
    ],
  },
  {
    key: "jogo",
    label: "Jogos zerados",
    titles: [
      "Gato Pixel",
      "Gato Caçador de Troféus",
      "Gato Zerador",
      "Gato Boss Final",
      "Gato Platina",
      "Lenda do Arcade",
      "Gato New Game+ Infinito",
    ],
  },
  {
    key: "filme",
    label: "Filmes vistos",
    titles: [
      "Gato Cinéfilo",
      "Gato Crítico",
      "Gato Diretor",
      "Gato Auteur",
      "Lenda do Cinema",
      "Imortal da Sétima Arte",
      "Gato da Cabana Negra",
    ],
  },
  {
    key: "serie",
    label: "Séries terminadas",
    titles: [
      "Gato Maratonista",
      "Gato do Cliffhanger",
      "Gato Devorador de Temporadas",
      "Gato Mestre das Maratonas",
      "Lenda do Streaming",
      "Imortal das Séries",
      "Gato do Último Episódio",
    ],
  },
] as const;

type TrackKey = (typeof TRACKS)[number]["key"];

function titleName(titleId: string | null): string | null {
  if (!titleId) return null;
  const [trackKey, indexRaw] = titleId.split("-");
  const track = TRACKS.find((t) => t.key === trackKey);
  const index = Number(indexRaw);
  if (!track || Number.isNaN(index)) return null;
  return track.titles[index] ?? null;
}

// Catálogo de boas-vindas estilo streaming: escolher o que gosta semeia
// o perfil de gosto (tags) que alimenta feed e recomendações. Os títulos
// abaixo são exemplos fictícios deste export — substitua pelo catálogo
// real (e pelas capas) do seu Hub.
const CATALOG: Array<{
  title: string;
  kind: "jogo" | "anime" | "série" | "filme";
  imageKey: string;
  tags: string[];
}> = [
  { title: "Lâmina do Amanhecer", kind: "anime", imageKey: "", tags: ["anime de ação", "sobrenatural"] },
  { title: "Cidade dos Ecos", kind: "anime", imageKey: "", tags: ["mistério", "ficção científica"] },
  { title: "Robôs de Jardim", kind: "anime", imageKey: "", tags: ["comédia", "fatia de vida"] },
  { title: "Reinos de Névoa", kind: "jogo", imageKey: "", tags: ["RPG", "dark fantasy"] },
  { title: "Circuito Neon", kind: "jogo", imageKey: "", tags: ["corrida", "arcade"] },
  { title: "O Último Farol", kind: "jogo", imageKey: "", tags: ["terror psicológico", "narrativa"] },
  { title: "Maré Alta", kind: "filme", imageKey: "", tags: ["drama", "mar"] },
  { title: "O Relógio de Vidro", kind: "filme", imageKey: "", tags: ["mistério", "surreal"] },
  { title: "Distrito Zero", kind: "série", imageKey: "", tags: ["ficção científica", "mistério"] },
  { title: "Turno da Noite", kind: "série", imageKey: "", tags: ["drama", "trabalho"] },
  { title: "Guardiões do Verão", kind: "anime", imageKey: "", tags: ["aventura", "amizade"] },
  { title: "Estrada de Poeira", kind: "filme", imageKey: "", tags: ["faroeste", "estrada"] },
];

const ICONS = {
  play: (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.8v14.4c0 .9 1 1.5 1.8 1L20 13a1.15 1.15 0 0 0 0-2L8.8 3.8C8 3.3 7 3.9 7 4.8z" /></svg>
  ),
  external: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M19 13.5V19a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5.5" /></svg>
  ),
  plus: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
  ),
  check: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m4.5 12.5 5 5 10-11" /></svg>
  ),
  bell: (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 22a2.6 2.6 0 0 0 2.6-2.6H9.4A2.6 2.6 0 0 0 12 22zm7-5.2v1.7H5v-1.7l1.8-1.8V10a5.2 5.2 0 0 1 4-5.1V4a1.2 1.2 0 0 1 2.4 0v.9a5.2 5.2 0 0 1 4 5.1v5L19 16.8z" /></svg>
  ),
  search: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20.5 20.5-4.6-4.6" /></svg>
  ),
  sliders: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1" /><circle cx="15" cy="7" r="2.2" fill="currentColor" stroke="none" /><circle cx="9" cy="12" r="2.2" fill="currentColor" stroke="none" /><circle cx="17" cy="17" r="2.2" fill="currentColor" stroke="none" /></svg>
  ),
  trophy: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 4h10v5a5 5 0 0 1-10 0V4z" /><path d="M7 5H4a1 1 0 0 0-1 1c0 2.2 1.8 4 4 4M17 5h3a1 1 0 0 1 1 1c0 2.2-1.8 4-4 4" /><path d="M12 14v3M8.5 20h7M10 17h4l.7 3H9.3L10 17z" /></svg>
  ),
  dice: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="4" /><circle cx="8.5" cy="8.5" r="1.4" fill="currentColor" stroke="none" /><circle cx="15.5" cy="15.5" r="1.4" fill="currentColor" stroke="none" /><circle cx="15.5" cy="8.5" r="1.4" fill="currentColor" stroke="none" /><circle cx="8.5" cy="15.5" r="1.4" fill="currentColor" stroke="none" /></svg>
  ),
  trash: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m3 0-1 13a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1L6 7" /></svg>
  ),
  pencil: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /><path d="m15 5 4 4" /></svg>
  ),
  eye: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2.5 12S6 5 12 5s9.5 7 9.5 7-3.5 7-9.5 7-9.5-7-9.5-7z" /><circle cx="12" cy="12" r="3" /></svg>
  ),
  chevL: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m14.5 5-7 7 7 7" /></svg>
  ),
  chevR: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9.5 5 7 7-7 7" /></svg>
  ),
  heart: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 20.7C6.4 17 3 13.6 3 9.9 3 7.2 5.1 5 7.8 5c1.7 0 3.3.9 4.2 2.3C12.9 5.9 14.5 5 16.2 5 18.9 5 21 7.2 21 9.9c0 3.7-3.4 7.1-9 10.8z" /></svg>
  ),
  heartBroken: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 20.7C6.4 17 3 13.6 3 9.9 3 7.2 5.1 5 7.8 5c1.7 0 3.3.9 4.2 2.3C12.9 5.9 14.5 5 16.2 5 18.9 5 21 7.2 21 9.9c0 3.7-3.4 7.1-9 10.8z" /><path d="m12.6 7.2-1.7 3 2.4 2.2-2 3.4" /></svg>
  ),
  history: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 2.6-6.4L3 8" /><path d="M3 3v5h5" /><path d="M12 7v5l3.5 2" /></svg>
  ),
  x: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
  ),
  tag: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12.6 3.6 21 12l-9 9-8.4-8.4A2 2 0 0 1 3 11.2V5a2 2 0 0 1 2-2h6.2a2 2 0 0 1 1.4.6z" /><circle cx="7.5" cy="7.5" r="1.3" fill="currentColor" stroke="none" /></svg>
  ),
  sort: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 4v13M4 14l3 3 3-3M17 20V7M14 10l3-3 3 3" /></svg>
  ),
  filter: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 5h16l-6.2 7.2v5.3L10.2 20v-7.8L4 5z" /></svg>
  ),
  lock: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true" style={{ width: 11, height: 11, verticalAlign: "-1px" }}><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>
  ),
};

function coverSrc(item: { imageKey: string | null; imageUrl: string | null }): string | null {
  if (item.imageUrl) return item.imageUrl;
  if (item.imageKey) return ASSETS[item.imageKey] ?? null;
  return null;
}

function Art({
  item,
  caption,
}: {
  item: { title: string; imageKey: string | null; imageUrl: string | null };
  caption: React.ReactNode;
}) {
  const src = coverSrc(item);
  return (
    <div className="art">
      {src ? (
        <img src={src} alt={item.title} />
      ) : (
        <div className="art-empty">{item.title}</div>
      )}
      <div className="caption">{caption}</div>
    </div>
  );
}

type View = "feed" | "backlog" | "recs" | "decide";
type Sheet =
  | "detail"
  | "settings"
  | "search"
  | "notices"
  | "collection"
  | "add"
  | "interest"
  | "edit"
  | "history"
  | null;

export function App() {
  const queryClient = useQueryClient();
  const state = useQuery({ queryKey: ["state"], queryFn: () => api.getState({}) });
  const data = state.data;

  const [view, setView] = useState<View>("feed");
  const [sheet, setSheet] = useState<Sheet>(null);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [filter, setFilter] = useState<string>("tudo");
  const [toast, setToast] = useState("");
  const [clock, setClock] = useState("--:--");
  const [showStats, setShowStats] = useState(false);
  const [searchText, setSearchText] = useState("");
  // formulário de adicionar título (qualquer trilha, qualquer estado)
  const [addTitle, setAddTitle] = useState("");
  const [addKind, setAddKind] = useState<Kind>("série");
  const [addState, setAddState] = useState(0);
  const [addNote, setAddNote] = useState("");
  const [addError, setAddError] = useState("");
  // edição de um título do Acompanhando (tocar na capa/título):
  // título, trilha, estado e nota — corrige trilha errada sem duplicar
  const [editId, setEditId] = useState<number | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editKind, setEditKind] = useState<Kind>("jogo");
  const [editState, setEditState] = useState(0);
  const [editNote, setEditNote] = useState("");
  const [editError, setEditError] = useState("");
  const stageRef = useRef<HTMLElement | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);

  // onboarding local state
  const [onboardName, setOnboardName] = useState("");
  const [pickedTitles, setPickedTitles] = useState<Set<string>>(new Set());
  const onboardInit = useRef(false);

  // aba Hoje: deck dos cartões do feed que acontecem hoje.
  // deckOrder guarda a ordem do baralho (deslizar gira a fila); o
  // arrasto em si mora dentro do HojeDeck, isolado: mover o dedo
  // redesenha só o deck, não o app inteiro.
  const [deckOrder, setDeckOrder] = useState<number[]>([]);
  const [undoRemove, setUndoRemove] = useState<{
    id: number;
    title: string;
    item: BacklogItem;
  } | null>(null);
  // captura rápida do topo (+): menu curto título/interesse
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  // filtro do Feed: trilha e tipo combinados (pílula ao lado do Histórico)
  const [feedTrackFilter, setFeedTrackFilter] = useState<string>("tudo");
  const [feedTypeFilter, setFeedTypeFilter] = useState<FeedTypeFilter>("tudo");
  const [feedFilterOpen, setFeedFilterOpen] = useState(false);
  // menu de estado do Acompanhando: ancorado na pílula tocada
  // (posição fixa calculada dela, pra não cortar na rolagem da lista)
  const [stateMenu, setStateMenu] = useState<{
    itemId: number;
    right: number;
    top: number | null;
    bottom: number | null;
  } | null>(null);
  // Acompanhando em lista: filtro por estado (Resumo), concluídos
  // recolhidos, ordenação e destaque vindo da busca contextual
  const [stateFilter, setStateFilter] = useState<number | null>(null);
  const [doneOpen, setDoneOpen] = useState(false);
  const [sortMode, setSortMode] = useState<"recentes" | "a-z" | "estado">("recentes");
  const [highlightId, setHighlightId] = useState<number | null>(null);
  // Perfil de gosto: títulos recolhidos + lista completa com busca/filtro
  const [profileExpanded, setProfileExpanded] = useState(false);
  const [profileSearch, setProfileSearch] = useState("");
  const [profileFilter, setProfileFilter] = useState<string>("tudo");
  // formulário de interesse (tag manual por trilha, com polaridade)
  const [interestTag, setInterestTag] = useState("");
  const [interestKind, setInterestKind] = useState<Kind>("jogo");
  const [interestPolarity, setInterestPolarity] = useState<"quero-mais" | "evitar">("quero-mais");
  const [interestError, setInterestError] = useState("");
  // deck Para você: cartão trazido pela busca pra frente da pilha.
  // Arrasto e voo da decisão moram dentro do RecDeck, isolados do
  // resto do app (mover o dedo não redesenha listas nem painéis).
  const [recFrontId, setRecFrontId] = useState<number | null>(null);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["state"] });

  function showToast(msg: string) {
    setUndoRemove(null);
    setToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(""), 2600);
  }

  // ---- fluidez invisível: confirmação otimista com volta atrás ----
  // Cada ação aplica o efeito no estado em cache no mesmo toque
  // (coração acende, cartão sai do deck, estado muda, toast
  // confirma) e o servidor grava atrás. Se ele recusar, volta o
  // retrato anterior e o toast avisa. Nada de esperar a resposta
  // pra tela confirmar — era isso que travava o ritmo do deck.
  const tempIdRef = useRef(-1);
  const nextTempId = () => tempIdRef.current--;
  const patchSeqRef = useRef(0);
  type OptimisticCtx = { previous: State | undefined; seq: number };
  function beginOptimistic(apply: (prev: State) => State): OptimisticCtx {
    const previous = queryClient.getQueryData<State>(["state"]);
    const seq = ++patchSeqRef.current;
    if (previous) queryClient.setQueryData<State>(["state"], apply(previous));
    // uma recarga em voo não pode pousar por cima da confirmação
    void queryClient.cancelQueries({ queryKey: ["state"] });
    return { previous, seq };
  }
  function rollback(ctx: OptimisticCtx | undefined) {
    if (!ctx?.previous) return;
    if (ctx.seq === patchSeqRef.current) {
      queryClient.setQueryData<State>(["state"], ctx.previous);
    } else {
      // outra ação já confirmou por cima deste retrato: quem
      // manda é o servidor, recarrega a verdade dele
      invalidate();
    }
  }
  // Recarrega o estado completo só quando esta é a última ação em
  // voo: decisão seguida de decisão no deck não espera a anterior
  // nem tem a confirmação sobrescrita pela recarga dela.
  const settleInvalidate = () => {
    if (queryClient.isMutating() <= 1) invalidate();
  };
  const currentState = () => queryClient.getQueryData<State>(["state"]);
  const saveErrorToast = () =>
    showToast("Não consegui salvar agora. Tenta de novo.");

  const setBacklogState = useMutation({
    mutationFn: (args: { id: number; state: number }) => api.setBacklogState(args),
    onMutate: (args) =>
      beginOptimistic((prev) => {
        const item = prev.backlog.find((b) => b.id === args.id);
        return withDerived(prev, {
          backlog: prev.backlog.map((b) =>
            b.id === args.id ? { ...b, state: args.state } : b,
          ),
          tastePicks: item
            ? ensurePick(prev.tastePicks, item.title, item.kind, nextTempId)
            : prev.tastePicks,
        });
      }),
    onError: (_error, _args, ctx) => {
      rollback(ctx);
      saveErrorToast();
    },
    onSettled: settleInvalidate,
  });
  const removeBacklogItem = useMutation({
    mutationFn: (item: BacklogItem) => api.removeBacklogItem({ id: item.id }),
    onMutate: (item) =>
      beginOptimistic((prev) =>
        withDerived(prev, {
          backlog: prev.backlog.filter((b) => b.id !== item.id),
          tastePicks: prev.tastePicks.filter(
            (p) => !(p.title === item.title && p.source === "adicionado"),
          ),
        }),
      ),
    onError: (_error, _args, ctx) => {
      rollback(ctx);
      saveErrorToast();
    },
    onSettled: settleInvalidate,
  });
  const restoreBacklogItem = useMutation({
    mutationFn: (args: { id: number; item: BacklogItem }) =>
      api.restoreBacklogItem({ id: args.id }),
    onMutate: (args) => {
      const ctx = beginOptimistic((prev) =>
        withDerived(prev, {
          backlog: prev.backlog.some((b) => b.id === args.item.id)
            ? prev.backlog
            : [args.item, ...prev.backlog],
          tastePicks: ensurePick(
            prev.tastePicks,
            args.item.title,
            args.item.kind,
            nextTempId,
          ),
        }),
      );
      showToast(`${args.item.title} voltou pro Acompanhando, do jeitinho que tava.`);
      return ctx;
    },
    onError: (_error, _args, ctx) => {
      rollback(ctx);
      saveErrorToast();
    },
    onSettled: settleInvalidate,
  });
  const hojeActionMut = useMutation({
    mutationFn: (args: { feedCardId: number; action: "vou" | "dispensar" | "lista" }) =>
      api.hojeAction(args),
    onMutate: (args) => {
      const card = currentState()?.feed.find((f) => f.id === args.feedCardId);
      const title = card?.backlogTitle ?? card?.title ?? "";
      const kind = card?.backlogKind ?? "jogo";
      const added =
        !!card &&
        args.action !== "dispensar" &&
        !(currentState()?.backlog.some((b) => b.title === title) ?? false);
      const ctx = beginOptimistic((prev) => {
        const c = prev.feed.find((f) => f.id === args.feedCardId);
        if (!c) return prev;
        const feed = prev.feed.map((f) =>
          f.id === c.id
            ? {
                ...f,
                hojeAction: args.action,
                hojeActionDate: appTodayKey(),
                seen: true,
              }
            : f,
        );
        if (args.action === "dispensar") return withDerived(prev, { feed });
        const upsert = upsertBacklog(
          prev,
          {
            title,
            kind,
            state: args.action === "vou" ? 1 : 0,
            sub: c.backlogSub ?? c.sub,
            imageKey: c.imageKey,
            imageUrl: c.imageUrl,
          },
          nextTempId,
          {
            keepExistingState: args.action === "lista",
            keepIfDone: args.action === "vou",
          },
        );
        return withDerived(prev, {
          feed,
          backlog: upsert.backlog,
          tastePicks: ensurePick(prev.tastePicks, title, kind, nextTempId),
        });
      });
      showToast(
        args.action === "vou"
          ? acceptToast(title, kind)
          : args.action === "lista"
            ? added
              ? `${title} entrou no Acompanhando.`
              : `${title} já tá no Acompanhando.`
            : `Dispensado do Hoje. ${title} continua no teu feed.`,
      );
      return ctx;
    },
    onError: (_error, _args, ctx) => {
      rollback(ctx);
      saveErrorToast();
    },
    onSettled: settleInvalidate,
  });
  const dismissNoticeMut = useMutation({
    mutationFn: (id: number) => api.dismissNotice({ id }),
    onMutate: (id) =>
      beginOptimistic((prev) =>
        withDerived(prev, {
          notices: prev.notices.filter((n) => n.id !== id),
        }),
      ),
    onError: (_error, _args, ctx) => {
      rollback(ctx);
      saveErrorToast();
    },
    onSettled: settleInvalidate,
  });
  const addFromFeed = useMutation({
    mutationFn: (args: { feedCardId: number; state: number }) =>
      api.addToBacklogFromFeed(args),
    onMutate: (args) => {
      const card =
        currentState()?.feed.find((f) => f.id === args.feedCardId) ??
        currentState()?.history.find((f) => f.id === args.feedCardId);
      const title = card?.backlogTitle ?? card?.title ?? "";
      const kind = card?.backlogKind ?? "jogo";
      const added =
        !!card &&
        !(currentState()?.backlog.some((b) => b.title === title) ?? false);
      const ctx = beginOptimistic((prev) => {
        const c =
          prev.feed.find((f) => f.id === args.feedCardId) ??
          prev.history.find((f) => f.id === args.feedCardId);
        if (!c) return prev;
        const upsert = upsertBacklog(
          prev,
          {
            title,
            kind,
            state: args.state,
            sub: c.backlogSub ?? c.sub,
            imageKey: c.imageKey,
            imageUrl: c.imageUrl,
          },
          nextTempId,
        );
        return withDerived(prev, {
          feed: prev.feed.map((f) =>
            f.id === c.id && !f.seen ? { ...f, seen: true } : f,
          ),
          backlog: upsert.backlog,
          tastePicks: ensurePick(prev.tastePicks, title, kind, nextTempId),
        });
      });
      showToast(
        args.state === 3
          ? `${title}: quero descobrir mais. Vou trazer novidades e similares.`
          : added
            ? `${title} entrou no Acompanhando.`
            : `${title} atualizado no Acompanhando.`,
      );
      return ctx;
    },
    onError: (_error, _args, ctx) => {
      rollback(ctx);
      saveErrorToast();
    },
    onSettled: settleInvalidate,
  });
  const addMyTitleMut = useMutation({
    mutationFn: (args: { title: string; kind: Kind; state: number; note: string }) =>
      api.addMyTitle(args),
    onMutate: (args) => {
      const prevView = view;
      const existing = currentState()?.backlog.find(
        (b) => b.title === args.title,
      );
      const ctx = beginOptimistic((prev) => {
        const found = prev.backlog.find((b) => b.title === args.title);
        const backlog = found
          ? prev.backlog.map((b) =>
              b.id === found.id
                ? {
                    ...b,
                    kind: args.kind,
                    state: args.state,
                    sub: args.note ? args.note : b.sub,
                  }
                : b,
            )
          : [
              {
                id: nextTempId(),
                title: args.title,
                sub:
                  args.note ||
                  (args.state === 3
                    ? "quero descobrir mais · adicionado por ti"
                    : "adicionado por ti"),
                kind: args.kind,
                imageKey: null,
                imageUrl: null,
                state: args.state,
                createdAt: new Date().toISOString(),
              },
              ...prev.backlog,
            ];
        return withDerived(prev, {
          backlog,
          tastePicks: ensurePick(prev.tastePicks, args.title, args.kind, nextTempId),
        });
      });
      setSheet(null);
      setView("backlog");
      setFilter("tudo");
      showToast(
        args.state === 3
          ? `${args.title}: quero descobrir mais. Daí ramificam novidades e similares.`
          : args.state === 2
            ? `${args.title} marcado como concluído. Pontos e títulos atualizados.`
            : `${args.title} ${existing ? "atualizado no Acompanhando" : "entrou no Acompanhando"}.`,
      );
      return { ...ctx, prevView };
    },
    onError: (error, _args, ctx) => {
      rollback(ctx);
      if (ctx?.prevView) setView(ctx.prevView);
      setSheet("add");
      setAddError(
        error instanceof Error && error.message
          ? error.message
          : "Não consegui salvar agora. Tenta de novo.",
      );
    },
    onSettled: settleInvalidate,
  });
  const updateBacklogMut = useMutation({
    mutationFn: (args: { id: number; title: string; kind: Kind; state: number; note: string }) =>
      api.updateBacklogItem(args),
    onMutate: (args) => {
      const item = currentState()?.backlog.find((b) => b.id === args.id);
      const ctx = beginOptimistic((prev) => {
        const found = prev.backlog.find((b) => b.id === args.id);
        if (!found) return prev;
        const renamedPicks =
          args.title !== found.title || args.kind !== found.kind
            ? prev.tastePicks.map((p) =>
                p.title === found.title && p.source === "adicionado"
                  ? { ...p, title: args.title, kind: args.kind }
                  : p,
              )
            : prev.tastePicks;
        return withDerived(prev, {
          backlog: prev.backlog.map((b) =>
            b.id === args.id
              ? {
                  ...b,
                  title: args.title,
                  kind: args.kind,
                  state: args.state,
                  sub: args.note,
                }
              : b,
          ),
          tastePicks: ensurePick(renamedPicks, args.title, args.kind, nextTempId),
        });
      });
      setSheet(null);
      showToast(
        item && args.kind !== item.kind
          ? `${args.title} agora tá em ${(KINDS.find((k) => k.value === args.kind)?.plural ?? args.kind).toLowerCase()}. Contagens atualizadas.`
          : args.state === 2
            ? `${args.title} concluído. Pontos e títulos atualizados.`
            : args.note
              ? `Nota salva em ${args.title}. Eu leio ela quando atualizar teu feed.`
              : `${args.title} atualizado no Acompanhando.`,
      );
      return ctx;
    },
    onError: (error, _args, ctx) => {
      rollback(ctx);
      setSheet("edit");
      setEditError(
        error instanceof Error && error.message
          ? error.message
          : "Não consegui salvar agora. Tenta de novo.",
      );
    },
    onSettled: settleInvalidate,
  });
  const answerRec = useMutation({
    mutationFn: (args: { id: number; answer: "quero" | "javi" | "descobrir" | "nao" }) =>
      api.answerRecommendation(args),
    onMutate: (args) => {
      const rec = currentState()?.recommendations.find((r) => r.id === args.id);
      const title = rec?.title ?? "";
      const ctx = beginOptimistic((prev) => {
        const found = prev.recommendations.find((r) => r.id === args.id);
        if (!found) return prev;
        const answered: Recommendation = {
          ...found,
          answer: args.answer,
          answeredAt: new Date().toISOString(),
        };
        const recommendations = prev.recommendations.map((r) =>
          r.id === args.id ? answered : r,
        );
        const recommendationHistory = prev.recommendationHistory.some(
          (r) => r.id === args.id,
        )
          ? prev.recommendationHistory.map((r) =>
              r.id === args.id ? answered : r,
            )
          : [answered, ...prev.recommendationHistory];
        if (args.answer === "nao") {
          return withDerived(prev, { recommendations, recommendationHistory });
        }
        const upsert = upsertBacklog(
          prev,
          {
            title: found.title,
            kind: found.kind,
            state:
              args.answer === "javi" ? 2 : args.answer === "descobrir" ? 3 : 0,
            sub: `${found.sub} · veio das recomendações`,
            imageKey: found.imageKey,
            imageUrl: found.imageUrl,
          },
          nextTempId,
        );
        return withDerived(prev, {
          recommendations,
          recommendationHistory,
          backlog: upsert.backlog,
          tastePicks: ensurePick(prev.tastePicks, found.title, found.kind, nextTempId),
        });
      });
      if (args.answer === "quero")
        showToast(`Match! ${title} entrou no Acompanhando como quero.`);
      else if (args.answer === "descobrir")
        showToast(`${title}: quero descobrir mais. Vou atrás de novidades e similares.`);
      else if (args.answer === "javi")
        showToast(`${title} entrou no Acompanhando como já vi/zerei.`);
      else
        showToast(`${title} foi pra lista de evitar. Não recomendo mais isso nem o relacionado.`);
      return ctx;
    },
    onError: (_error, _args, ctx) => {
      rollback(ctx);
      saveErrorToast();
    },
    onSettled: settleInvalidate,
  });
  const undoRecDecision = useMutation({
    mutationFn: (id: number) => api.undoRecommendationDecision({ id }),
    onMutate: (id) => {
      const rec =
        currentState()?.recommendationHistory.find((r) => r.id === id) ??
        currentState()?.recommendations.find((r) => r.id === id);
      // pilha cheia (50 pendentes): o servidor recusa o desfazer
      // pra não passar do teto — nem confirma na tela, a decisão
      // continua no Histórico até ele decidir uma da pilha
      const stateNow = currentState();
      if (
        stateNow &&
        stateNow.recommendationPendingCount >= stateNow.recommendationLimit
      ) {
        showToast(
          `A pilha do Para você já está cheia (${stateNow.recommendationPendingCount}/${stateNow.recommendationLimit}). Decide uma recomendação antes de desfazer essa — ela continua no Histórico.`,
        );
        return beginOptimistic((prev) => prev);
      }
      const ctx = beginOptimistic((prev) => {
        const inPile = prev.recommendations.some((r) => r.id === id);
        const fromHistory = prev.recommendationHistory.find((r) => r.id === id);
        return withDerived(prev, {
          // o cartão volta pra pilha na hora; o destino no
          // Acompanhando/lista de evitar o servidor desfaz e a
          // recarga confirma (o cliente não sabe o retrato dele)
          recommendations: inPile
            ? prev.recommendations.map((r) =>
                r.id === id ? { ...r, answer: null, answeredAt: null } : r,
              )
            : fromHistory
              ? [
                  { ...fromHistory, answer: null, answeredAt: null },
                  ...prev.recommendations,
                ]
              : prev.recommendations,
          recommendationHistory: prev.recommendationHistory.filter(
            (r) => r.id !== id,
          ),
        });
      });
      showToast(`Decisão desfeita — ${rec?.title ?? ""} voltou pra pilha do Para você.`);
      return ctx;
    },
    onError: (error, _args, ctx) => {
      rollback(ctx);
      // recusa do teto tem explicação própria; o resto é o aviso
      // genérico de sempre
      if (error instanceof Error && error.message.includes("pilha do Para você")) {
        showToast(error.message);
      } else {
        saveErrorToast();
      }
    },
    onSettled: settleInvalidate,
  });
  const addInterestMut = useMutation({
    mutationFn: (args: { tag: string; kind: Kind; polarity: "quero-mais" | "evitar" }) =>
      api.addManualInterest(args),
    onMutate: (args) => {
      const ctx = beginOptimistic((prev) => {
        const found = prev.interests.find(
          (i) =>
            i.kind === args.kind &&
            i.tag.toLowerCase() === args.tag.toLowerCase(),
        );
        return withDerived(prev, {
          interests: found
            ? prev.interests.map((i) =>
                i.id === found.id
                  ? { ...i, tag: args.tag, polarity: args.polarity }
                  : i,
              )
            : [
                ...prev.interests,
                {
                  id: nextTempId(),
                  kind: args.kind,
                  tag: args.tag,
                  polarity: args.polarity,
                },
              ],
        });
      });
      setSheet("settings");
      const kindLabel = KINDS.find((k) => k.value === args.kind)?.plural ?? args.kind;
      showToast(
        args.polarity === "quero-mais"
          ? `Interesse “${args.tag}” em ${kindLabel}: quero mais disso. Recomendo a partir da tag.`
          : `Interesse “${args.tag}” em ${kindLabel}: evitar. Não recomendo isso.`,
      );
      return ctx;
    },
    onError: (error, _args, ctx) => {
      rollback(ctx);
      setSheet("interest");
      setInterestError(
        error instanceof Error && error.message
          ? error.message
          : "Não consegui salvar agora. Tenta de novo.",
      );
    },
    onSettled: settleInvalidate,
  });
  const removeInterestMut = useMutation({
    mutationFn: (id: number) => api.removeManualInterest({ id }),
    onMutate: (id) => {
      const tag = currentState()?.interests.find((i) => i.id === id)?.tag ?? "";
      const ctx = beginOptimistic((prev) =>
        withDerived(prev, {
          interests: prev.interests.filter((i) => i.id !== id),
        }),
      );
      showToast(`Tag “${tag}” removida do teu perfil de gosto.`);
      return ctx;
    },
    onError: (_error, _args, ctx) => {
      rollback(ctx);
      saveErrorToast();
    },
    onSettled: settleInvalidate,
  });
  const reactFeed = useMutation({
    mutationFn: (args: { id: number; reaction: "like" | "dislike" | null }) =>
      api.reactFeedCard(args),
    onMutate: (args) => {
      const card =
        currentState()?.feed.find((f) => f.id === args.id) ??
        currentState()?.history.find((f) => f.id === args.id);
      const ctx = beginOptimistic((prev) =>
        withDerived(prev, {
          feed: prev.feed.map((f) =>
            f.id === args.id ? { ...f, reaction: args.reaction } : f,
          ),
          history: prev.history.map((f) =>
            f.id === args.id ? { ...f, reaction: args.reaction } : f,
          ),
        }),
      );
      showToast(
        args.reaction === "like"
          ? `Gostei em “${card?.title ?? ""}”: trago mais disso e ele vai pro teu histórico depois de um dia.`
          : args.reaction === "dislike"
            ? `Não gostei em “${card?.title ?? ""}”: some depois de um dia e trago menos disso. Dá pra corrigir até lá.`
            : "Reação removida.",
      );
      return ctx;
    },
    onError: (_error, _args, ctx) => {
      rollback(ctx);
      saveErrorToast();
    },
    onSettled: settleInvalidate,
  });
  const reactRec = useMutation({
    mutationFn: (args: { id: number; reaction: "like" | "dislike" | null }) =>
      api.reactRecommendation(args),
    onMutate: (args) => {
      const rec = currentState()?.recommendations.find((r) => r.id === args.id);
      const ctx = beginOptimistic((prev) =>
        withDerived(prev, {
          recommendations: prev.recommendations.map((r) =>
            r.id === args.id ? { ...r, reaction: args.reaction } : r,
          ),
          recommendationHistory: prev.recommendationHistory.map((r) =>
            r.id === args.id ? { ...r, reaction: args.reaction } : r,
          ),
        }),
      );
      showToast(
        args.reaction === "like"
          ? `Gostei anotado em ${rec?.title ?? ""}. Mais recomendações assim.`
          : args.reaction === "dislike"
            ? `Não gostei anotado em ${rec?.title ?? ""}. Menos disso nas próximas.`
            : "Reação removida.",
      );
      return ctx;
    },
    onError: (_error, _args, ctx) => {
      rollback(ctx);
      saveErrorToast();
    },
    onSettled: settleInvalidate,
  });
  const markSeen = useMutation({
    mutationFn: () => api.markFeedSeen({}),
    onMutate: () =>
      beginOptimistic((prev) =>
        withDerived(prev, {
          feed: prev.feed.map((f) => (f.seen ? f : { ...f, seen: true })),
        }),
      ),
    onError: (_error, _args, ctx) => rollback(ctx),
    onSettled: settleInvalidate,
  });
  const selectTitleMut = useMutation({
    mutationFn: (titleId: string) => api.selectTitle({ titleId }),
    onMutate: (titleId) =>
      beginOptimistic((prev) =>
        withDerived(prev, {
          profile: { ...prev.profile, selectedTitle: titleId },
        }),
      ),
    onError: (_error, _args, ctx) => {
      rollback(ctx);
      saveErrorToast();
    },
    onSettled: settleInvalidate,
  });
  const setThemeMut = useMutation({
    mutationFn: (theme: number) => api.setWaveTheme({ theme }),
    onMutate: (theme) =>
      beginOptimistic((prev) =>
        withDerived(prev, {
          profile: { ...prev.profile, waveTheme: theme },
        }),
      ),
    onError: (_error, _args, ctx) => {
      rollback(ctx);
      saveErrorToast();
    },
    onSettled: settleInvalidate,
  });
  const setToggleMut = useMutation({
    mutationFn: (args: { key: string; on: boolean }) => api.setToggle(args),
    onMutate: (args) =>
      beginOptimistic((prev) =>
        withDerived(prev, {
          profile: {
            ...prev.profile,
            toggles: { ...prev.profile.toggles, [args.key]: args.on },
          },
        }),
      ),
    onError: (_error, _args, ctx) => {
      rollback(ctx);
      saveErrorToast();
    },
    onSettled: settleInvalidate,
  });
  const removePickMut = useMutation({
    mutationFn: (id: number) => api.removeTastePick({ id }),
    onMutate: (id) =>
      beginOptimistic((prev) =>
        withDerived(prev, {
          tastePicks: prev.tastePicks.filter((p) => p.id !== id),
        }),
      ),
    onError: (_error, _args, ctx) => {
      rollback(ctx);
      saveErrorToast();
    },
    onSettled: settleInvalidate,
  });
  const resetOnboardingMut = useMutation({
    mutationFn: () => api.resetOnboarding({}),
    onMutate: () => {
      onboardInit.current = false;
      setSheet(null);
      return beginOptimistic((prev) =>
        withDerived(prev, {
          profile: { ...prev.profile, onboarded: false },
        }),
      );
    },
    onError: (_error, _args, ctx) => {
      rollback(ctx);
      saveErrorToast();
    },
    onSettled: settleInvalidate,
  });
  const completeOnboardingMut = useMutation({
    mutationFn: (titles: Set<string>) =>
      api.completeOnboarding({
        name: onboardName.trim() || "Você",
        picks: CATALOG.filter((c) => titles.has(c.title)).map((c) => ({
          title: c.title,
          kind: c.kind,
          tags: c.tags,
        })),
      }),
    onMutate: (titles) => {
      const ctx = beginOptimistic((prev) =>
        withDerived(prev, {
          profile: {
            ...prev.profile,
            name: onboardName.trim() || "Você",
            onboarded: true,
          },
          tastePicks: [
            ...prev.tastePicks.filter((p) => p.source !== "catalogo"),
            ...CATALOG.filter((c) => titles.has(c.title)).map((c) => ({
              id: nextTempId(),
              title: c.title,
              kind: c.kind,
              tags: c.tags,
              source: "catalogo",
            })),
          ],
        }),
      );
      showToast("Perfil criado. Bora pro teu hub.");
      return ctx;
    },
    onError: (_error, _args, ctx) => {
      rollback(ctx);
      saveErrorToast();
    },
    onSettled: settleInvalidate,
  });

  // palco 1036x720 escalado, como na prévia aprovada — mas encaixado na
  // área visível de verdade: no iPad a barra do shell come parte da
  // altura e o rodapé (avisos) ficava cortado. visualViewport diz o que
  // dá pra ver; o palco centra nessa área, nunca fora dela.
  // Teclado (regra de teclado): tocar no campo SÓ foca. Nem o
  // palco nem o painel aberto mudam de tamanho ou de posição quando o
  // teclado abre ou fecha — a geometria externa do painel é fixa
  // (588px no CSS) e independente do visualViewport.
  // Campo baixo atrás do teclado: UM mecanismo só, determinístico.
  // A versão anterior recalculava a rolagem interna a cada passo da
  // animação do teclado (resize/scroll do visualViewport + rAF),
  // somando deslocamentos incrementais e brigando com a rolagem
  // nativa do iOS ao focar — às vezes passava do conteúdo, caía no
  // respiro vazio do fim da rolagem e o painel ficava um retângulo
  // escuro vazio ("sobe e some", vídeo de 11/12 à noite; intermitente
  // porque dependia da corrida). Agora: espera o teclado assentar
  // (debounce sobre os passos da animação), calcula UMA vez o
  // scrollTop ABSOLUTO que põe o campo focado logo acima do teclado,
  // limitado ao fim real do conteúdo — nunca rola pra além dele, o
  // painel nunca esvazia — e atribui. Repetir a conta dá o mesmo
  // valor (idempotente): se a rolagem nativa do iOS mexer depois, a
  // conferência única recoloca no mesmo lugar, sem somar nada.
  // Ao fechar o teclado, a rolagem volta à posição de antes do foco.
  // Teclado flutuante não encolhe o visualViewport: nada muda.
  const fullViewRef = useRef<{ w: number; h: number } | null>(null);
  const kbPadRef = useRef(0);
  const stageTransformRef = useRef("");
  // posição da rolagem interna antes da sessão de digitação, pra
  // restaurar limpo quando o teclado fechar
  const savedScrollRef = useRef<{ scroller: HTMLElement; top: number } | null>(null);
  // teclado já esteve aberto nesta sessão de digitação (distingue
  // esconder o teclado mantendo o foco de teclado flutuante, que
  // nunca encolhe a altura e não deve restaurar nada)
  const kbWasOpenRef = useRef(false);
  const prevSheetRef = useRef<Sheet>(null);
  useEffect(() => {
    function isEditing(el: Element | null): el is HTMLElement {
      return (
        el instanceof HTMLElement &&
        (el.tagName === "INPUT" ||
          el.tagName === "TEXTAREA" ||
          el.tagName === "SELECT" ||
          el.isContentEditable)
      );
    }
    // parte do contêiner que dá pra ver de verdade: interseção dele
    // com o visualViewport assentado (acima do teclado)
    function visibleSlice(scroller: HTMLElement) {
      const sr = scroller.getBoundingClientRect();
      const vv = window.visualViewport;
      const vvTop = vv?.offsetTop ?? 0;
      const vvBottom = vvTop + (vv?.height ?? window.innerHeight);
      const top = Math.max(sr.top, vvTop);
      const bottom = Math.min(sr.bottom, vvBottom);
      return bottom - top >= 40 ? { top, bottom } : { top: sr.top, bottom: sr.bottom };
    }
    // UMA rolagem, absoluta e limitada: põe o campo focado dentro da
    // parte visível acima do teclado. Campo já visível = não mexe
    // (título e busca nunca rolam). O limite é o fim REAL do
    // conteúdo (scrollHeight sem o respiro do teclado): impossível
    // rolar pra área vazia e esvaziar o painel.
    function revealField(field: HTMLElement) {
      const scroller = field.closest<HTMLElement>(".sheet-body, .onboarding");
      if (!scroller) return;
      const sr = scroller.getBoundingClientRect();
      const fr = field.getBoundingClientRect();
      const scale = scroller.clientWidth ? sr.width / scroller.clientWidth : 1;
      const slice = visibleSlice(scroller);
      if (fr.top >= slice.top + 8 && fr.bottom <= slice.bottom - 8) return;
      // posição do campo nas coordenadas do conteúdo (px do palco)
      const fieldTop = (fr.top - sr.top) / scale + scroller.scrollTop;
      const fieldH = fr.height / scale;
      const sliceTop = (slice.top - sr.top) / scale;
      const sliceH = (slice.bottom - slice.top) / scale;
      const target =
        fr.bottom > slice.bottom - 8
          ? fieldTop + fieldH - (sliceTop + sliceH - 12)
          : fieldTop - sliceTop - 12;
      const contentEnd = scroller.scrollHeight - kbPadRef.current;
      const maxUseful = Math.max(0, contentEnd - (sliceTop + sliceH));
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      scroller.scrollTop = Math.min(Math.max(0, target), maxUseful, maxScroll);
    }
    let settleTimer = 0;
    let verifyTimer = 0;
    let restoreTimer = 0;
    // espera a animação do teclado assentar (visualViewport para de
    // mudar) e só então revela — uma vez. A conferência 350ms depois
    // cobre a rolagem nativa do iOS chegando atrasada: mesma conta
    // absoluta, mesmo valor, nada acumula.
    function scheduleReveal() {
      window.clearTimeout(settleTimer);
      window.clearTimeout(verifyTimer);
      settleTimer = window.setTimeout(() => {
        const active = document.activeElement;
        if (!isEditing(active)) return;
        revealField(active);
        verifyTimer = window.setTimeout(() => {
          const again = document.activeElement;
          if (isEditing(again)) revealField(again);
        }, 350);
      }, 160);
    }
    function scheduleRestore() {
      const saved = savedScrollRef.current;
      if (!saved) return;
      window.clearTimeout(restoreTimer);
      restoreTimer = window.setTimeout(() => {
        // teclado reabriu no meio do prazo: não restaura
        const vvH = window.visualViewport?.height ?? window.innerHeight;
        const fullH = fullViewRef.current?.h ?? vvH;
        if (vvH < fullH - 120) return;
        kbWasOpenRef.current = false;
        saved.scroller.scrollTop = saved.top;
        if (savedScrollRef.current === saved) savedScrollRef.current = null;
      }, 320);
    }
    let shrinkTimer = 0;
    function fit() {
      const stage = stageRef.current;
      if (!stage) return;
      const vv = window.visualViewport;
      const width = vv?.width ?? window.innerWidth;
      const height = vv?.height ?? window.innerHeight;
      const offsetTop = vv?.offsetTop ?? 0;
      const active = document.activeElement;
      const editing = isEditing(active);
      const prev = fullViewRef.current;
      // A altura cheia NUNCA encolhe por causa do teclado: o
      // visualViewport cai em degraus ao abrir e sobe em degraus ao
      // fechar, e aceitar qualquer degrau como referência fazia o
      // palco re-escalar/recentrar no meio da animação. Altura menor
      // só vira referência quando a queda é pequena (barra do shell,
      // não teclado), sem campo focado e estável por um instante.
      if (!prev || Math.abs(prev.w - width) >= 2) {
        fullViewRef.current = {
          w: width,
          h: editing ? Math.max(height, window.innerHeight) : height,
        };
      } else if (height >= prev.h - 2) {
        window.clearTimeout(shrinkTimer);
        fullViewRef.current = { w: width, h: Math.max(prev.h, height) };
      } else if (!editing && height >= prev.h - 120) {
        window.clearTimeout(shrinkTimer);
        shrinkTimer = window.setTimeout(() => {
          if (!isEditing(document.activeElement)) {
            const cur = fullViewRef.current;
            if (cur && Math.abs(cur.w - width) < 2) {
              fullViewRef.current = { w: width, h: height };
              fit();
            }
          }
        }, 450);
      }
      const full = fullViewRef.current ?? { w: width, h: height };
      // Palco sempre encaixado na altura CHEIA e SEM seguir o
      // offset do visualViewport: com teclado o iOS desloca o
      // visualViewport pra revelar o campo, e seguir esse
      // deslocamento arrastava o palco (e o painel) junto — outra
      // fonte do "sobe e some" e do fantasma nas transições.
      const s = Math.min(width / 1036, full.h / 720);
      const x = (width - 1036 * s) / 2;
      const y = (full.h - 720 * s) / 2;
      const transform = `translate(${x}px, ${y}px) scale(${s})`;
      if (transform !== stageTransformRef.current) {
        stageTransformRef.current = transform;
        stage.style.left = "0";
        stage.style.top = "0";
        stage.style.transform = transform;
        stage.style.transformOrigin = "0 0";
      }
      // Painel NÃO se adapta: largura, altura e posição fixas. Só o
      // respiro no fim da rolagem interna cresce (monotônico, até o
      // painel fechar) pra campo baixo poder subir acima do teclado.
      const visibleBottom = offsetTop + height;
      const sheetBottomScreen = y + (76 + 588) * s;
      const overlap = Math.max(0, (sheetBottomScreen - visibleBottom) / s);
      if (overlap > kbPadRef.current) {
        kbPadRef.current = Math.min(588, overlap);
        stage.style.setProperty("--kb-pad", `${kbPadRef.current}px`);
      }
      if (overlap > 0) {
        kbWasOpenRef.current = true;
        window.clearTimeout(restoreTimer);
        if (editing) scheduleReveal();
      } else if (height >= full.h - 2 && kbWasOpenRef.current) {
        // teclado fechou de vez — inclusive escondido com o campo
        // ainda focado: conteúdo volta limpo à posição de antes do
        // foco (com atraso pra não mover botão sob o dedo)
        scheduleRestore();
      }
    }
    // troca de painel: abrir começa do topo (rolagem herdada da
    // sessão anterior abria painel vazio); fechar só limpa respiro e
    // rolagem DEPOIS da animação de saída — limpar na hora encolhia
    // a área rolável e o conteúdo pulava dentro do painel descendo
    // (fantasma na transição).
    let closeTimer = 0;
    if (sheet !== prevSheetRef.current) {
      prevSheetRef.current = sheet;
      savedScrollRef.current = null;
      if (sheet !== null) {
        kbPadRef.current = 0;
        stageRef.current?.style.removeProperty("--kb-pad");
        stageRef.current
          ?.querySelector(".sheet.open .sheet-body")
          ?.scrollTo({ top: 0 });
      } else {
        closeTimer = window.setTimeout(() => {
          kbPadRef.current = 0;
          stageRef.current?.style.removeProperty("--kb-pad");
          stageRef.current
            ?.querySelectorAll(".sheet-body")
            .forEach((el) => el.scrollTo({ top: 0 }));
        }, 520);
      }
    }
    const onResize = () => fit();
    const onFocusIn = (e: FocusEvent) => {
      window.clearTimeout(restoreTimer);
      // guarda a posição de antes da sessão de digitação (só a
      // primeira: trocar de título pra nota com teclado aberto não
      // sobrescreve a posição original)
      const target = e.target instanceof Element ? e.target : null;
      if (isEditing(target) && !savedScrollRef.current) {
        const scroller = target.closest<HTMLElement>(".sheet-body, .onboarding");
        if (scroller) {
          savedScrollRef.current = { scroller, top: scroller.scrollTop };
        }
      }
      fit();
    };
    const onFocusOut = () => {
      window.setTimeout(() => fit(), 60);
    };
    fit();
    window.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("resize", onResize);
    window.addEventListener("focusin", onFocusIn);
    window.addEventListener("focusout", onFocusOut);
    return () => {
      window.clearTimeout(shrinkTimer);
      window.clearTimeout(settleTimer);
      window.clearTimeout(verifyTimer);
      window.clearTimeout(restoreTimer);
      window.clearTimeout(closeTimer);
      window.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
      window.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("focusout", onFocusOut);
    };
  }, [data !== undefined, sheet]);

  // relógio no fuso do app
  useEffect(() => {
    function tick() {
      try {
        setClock(
          new Intl.DateTimeFormat("pt-BR", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
            timeZone: APP_TIME_ZONE,
          }).format(new Date()),
        );
      } catch {
        /* mantém --:-- */
      }
    }
    tick();
    const id = window.setInterval(tick, 20000);
    return () => window.clearInterval(id);
  }, []);

  // linha embaixo do nome alternando título <-> estatísticas
  useEffect(() => {
    const id = window.setInterval(() => setShowStats((v) => !v), 4200);
    return () => window.clearInterval(id);
  }, []);

  // dim + escurecimento do fundo quando um sheet abre (prévia aprovada)
  useEffect(() => {
    document.body.classList.toggle("sheet-open", sheet !== null);
    return () => document.body.classList.remove("sheet-open");
  }, [sheet]);

  // sheet aberto bloqueia o fundo: dentro do palco quem recebe o
  // clique fora do sheet é o .sheet-blocker (fecha sem tocar nos
  // cartões/links atrás); fora do palco, este listener fecha também.
  // O toast fica de fora pra o Desfazer continuar clicável.
  useEffect(() => {
    if (sheet === null) return;
    function onPointerDown(e: PointerEvent) {
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (stageRef.current?.contains(target)) return;
      if (target.closest(".toast")) return;
      setSheet(null);
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [sheet]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setSheet(null);
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // tema da onda salvo: uma cor manda em tudo (fundo, acento, luz)
  const themeIdx = data?.profile.waveTheme ?? 0;
  useEffect(() => {
    const theme = THEMES[themeIdx] ?? THEMES[0];
    if (!theme) return;
    const root = document.documentElement.style;
    root.setProperty("--accent", theme.accent);
    root.setProperty("--accent-2", theme.accent2);
    root.setProperty("--accent-bright", theme.bright);
    root.setProperty("--on-accent", theme.on);
    root.setProperty("--glow", `rgba(${theme.c1[0]},${theme.c1[1]},${theme.c1[2]},.42)`);
    root.setProperty("--accent-soft", `rgba(${theme.c1[0]},${theme.c1[1]},${theme.c1[2]},.16)`);
  }, [themeIdx]);

  // pré-preenche o onboarding com o que já existe ao reabrir o catálogo
  useEffect(() => {
    if (data && !data.profile.onboarded && !onboardInit.current) {
      onboardInit.current = true;
      setOnboardName(data.profile.name === "Você" ? "" : data.profile.name || "");
      setPickedTitles(
        new Set(
          data.tastePicks
            .filter((p) => p.source === "catalogo")
            .map((p) => p.title),
        ),
      );
    }
  }, [data]);

  // Derivados em cache: com 162 títulos e dezenas de cartões,
  // refiltrar/reordenar tudo a cada render (relógio, toast, tecla
  // no formulário) era custo à toa. Cada derivado só recalcula
  // quando a fatia dele muda; itens não tocados mantêm identidade
  // (patch otimista e structural sharing da recarga), então as
  // linhas/cartões memoizados também não redesenham.
  const backlogTitles = useMemo(
    () => new Set((data?.backlog ?? []).map((b) => b.title)),
    [data?.backlog],
  );
  // Hoje é recorte do feed: só o que acontece hoje de fato ({APP_TIME_ZONE_LABEL}),
  // tenha ele interagido/curtido ou não — fora só o "não gostei" e o
  // que ele já resolveu no deck de hoje.
  const hojeCards = useMemo(() => {
    const todayKey = appTodayKey();
    return (data?.feed ?? [])
      .filter(
        (card) =>
          card.eventAt !== null &&
          appDateKeyOf(card.eventAt) === todayKey &&
          card.reaction !== "dislike" &&
          card.hojeActionDate !== todayKey,
      )
      .sort((a, b) => Date.parse(a.eventAt ?? "") - Date.parse(b.eventAt ?? ""));
  }, [data?.feed]);
  const deckCards = useMemo(
    () =>
      deckOrder
        .map((id) => hojeCards.find((c) => c.id === id))
        .filter((c): c is FeedCard => c !== undefined),
    [deckOrder, hojeCards],
  );
  const kindCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const item of data?.backlog ?? []) {
      counts[item.kind] = (counts[item.kind] ?? 0) + 1;
    }
    return counts;
  }, [data?.backlog]);
  // o que ele acompanha e alimenta o feed: jogando/assistindo e
  // quero descobrir mais
  const following = useMemo(
    () => (data?.backlog ?? []).filter((b) => b.state === 1 || b.state === 3),
    [data?.backlog],
  );
  const tasteTags = useMemo(
    () =>
      Array.from(
        new Set((data?.tastePicks ?? []).flatMap((p) => p.tags)),
      ).slice(0, 14),
    [data?.tastePicks],
  );
  const backlogKindByTitle = useMemo(
    () => new Map((data?.backlog ?? []).map((b) => [b.title, b.kind])),
    [data?.backlog],
  );
  // filtro do Feed: trilha vem do backlogKind do cartão; sem ele,
  // do título acompanhado já estar no Acompanhando. Sem trilha
  // identificável, o cartão só aparece em Tudo.
  const filteredFeed = useMemo(() => {
    const trackOf = (card: FeedCard): string | null => {
      if (card.backlogKind && KINDS.some((k) => k.value === card.backlogKind))
        return card.backlogKind;
      const topic = card.topicTitle ?? card.backlogTitle;
      return (topic && backlogKindByTitle.get(topic)) || null;
    };
    return (data?.feed ?? []).filter(
      (card) =>
        (feedTrackFilter === "tudo" || trackOf(card) === feedTrackFilter) &&
        (feedTypeFilter === "tudo" || feedCardType(card) === feedTypeFilter),
    );
  }, [data?.feed, backlogKindByTitle, feedTrackFilter, feedTypeFilter]);
  // contagens do menu de filtro, só quando ele está aberto
  const feedFilterCounts = useMemo(() => {
    if (!feedFilterOpen) return null;
    const trackOf = (card: FeedCard): string | null => {
      if (card.backlogKind && KINDS.some((k) => k.value === card.backlogKind))
        return card.backlogKind;
      const topic = card.topicTitle ?? card.backlogTitle;
      return (topic && backlogKindByTitle.get(topic)) || null;
    };
    const feed = data?.feed ?? [];
    const byTrack: Record<string, number> = {};
    for (const value of ["tudo", "jogo", "filme", "série", "anime"]) {
      byTrack[value] = feed.filter(
        (card) =>
          (value === "tudo" || trackOf(card) === value) &&
          (feedTypeFilter === "tudo" || feedCardType(card) === feedTypeFilter),
      ).length;
    }
    const byType: Record<string, number> = {};
    for (const option of FEED_TYPE_OPTIONS) {
      byType[option.value] = feed.filter(
        (card) =>
          (feedTrackFilter === "tudo" || trackOf(card) === feedTrackFilter) &&
          (option.value === "tudo" || feedCardType(card) === option.value),
      ).length;
    }
    return { byTrack, byType };
  }, [feedFilterOpen, data?.feed, backlogKindByTitle, feedTrackFilter, feedTypeFilter]);
  // pilha do Para você: só recomendação não decidida; decidida mora
  // no histórico e só volta por desfazer
  const recQueue = useMemo(() => {
    const base = (data?.recommendations ?? []).filter((r) => !r.answer);
    return recFrontId !== null && base.some((r) => r.id === recFrontId)
      ? [
          ...base.filter((r) => r.id === recFrontId),
          ...base.filter((r) => r.id !== recFrontId),
        ]
      : base;
  }, [data?.recommendations, recFrontId]);
  const positiveInterestTags = useMemo(
    () =>
      new Set(
        (data?.interests ?? [])
          .filter((interest) => interest.polarity === "quero-mais")
          .map((interest) => normalizeText(interest.tag)),
      ),
    [data?.interests],
  );
  // Acompanhando em lista: agrupado por estado (em andamento, quero,
  // descobrindo; concluídos recolhidos), ordenação dentro do grupo
  const acompGroups = useMemo(() => {
    const inTrack = (data?.backlog ?? []).filter(
      (item) => filter === "tudo" || item.kind === filter,
    );
    const sortList = (list: BacklogItem[]) =>
      [...list].sort((a, b) => {
        if (sortMode === "a-z") return a.title.localeCompare(b.title, "pt-BR");
        if (sortMode === "estado")
          return a.state - b.state || a.title.localeCompare(b.title, "pt-BR");
        return Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id;
      });
    return [1, 0, 3, 2].map((stateValue) => ({
      state: stateValue,
      label:
        stateValue === 1
          ? "Em andamento"
          : stateValue === 0
            ? "Quero"
            : stateValue === 3
              ? "Descobrindo"
              : "Concluídos",
      items: sortList(inTrack.filter((item) => item.state === stateValue)),
    }));
  }, [data?.backlog, filter, sortMode]);
  const resumoCounts = useMemo(() => {
    const inTrack = (data?.backlog ?? []).filter(
      (item) => filter === "tudo" || item.kind === filter,
    );
    return [0, 1, 3, 2].map(
      (stateValue) =>
        inTrack.filter((item) => item.state === stateValue).length,
    );
  }, [data?.backlog, filter]);
  const profilePicks = useMemo(() => {
    const picks = data?.tastePicks ?? [];
    if (!profileExpanded) return picks.slice(0, 8);
    const needle = normalizeText(profileSearch.trim());
    return picks.filter(
      (pick) =>
        (profileFilter === "tudo" || pick.kind === profileFilter) &&
        (!needle || normalizeText(pick.title).includes(needle)),
    );
  }, [data?.tastePicks, profileExpanded, profileFilter, profileSearch]);

  // Callbacks estáveis pros componentes memoizados (cartões do
  // feed, linhas do Acompanhando, decks, painéis de lista): sem
  // eles, cada render do App criaria closures novas e a
  // memoização não seguraria nada.
  const closeSheet = useCallback(() => setSheet(null), []);
  const openSheet = useCallback(
    (name: Exclude<Sheet, null>) => {
      setSheet(name);
      if (name === "notices" && (data?.unseenCount ?? 0) > 0) {
        markSeen.mutate();
      }
    },
    [data?.unseenCount, markSeen.mutate],
  );
  const openDetail = useCallback((id: number) => {
    setDetailId(id);
    setSheet("detail");
  }, []);
  const openAdd = useCallback(
    (prefill?: { title?: string; kind?: Kind; state?: number }) => {
      setAddTitle(prefill?.title ?? "");
      setAddKind(prefill?.kind ?? "série");
      setAddState(prefill?.state ?? 0);
      setAddNote("");
      setAddError("");
      setSheet("add");
    },
    [],
  );
  const addFromFeedCb = useCallback(
    (feedCardId: number, state: number) =>
      addFromFeed.mutate({ feedCardId, state }),
    [addFromFeed.mutate],
  );
  const reactFeedCb = useCallback(
    (id: number, reaction: "like" | "dislike" | null) =>
      reactFeed.mutate({ id, reaction }),
    [reactFeed.mutate],
  );
  const reactRecCb = useCallback(
    (id: number, reaction: "like" | "dislike" | null) =>
      reactRec.mutate({ id, reaction }),
    [reactRec.mutate],
  );
  const decideRecCb = useCallback(
    (rec: Recommendation, decision: "quero" | "javi" | "nao") => {
      setRecFrontId(null);
      answerRec.mutate({ id: rec.id, answer: decision });
    },
    [answerRec.mutate],
  );
  const rotateDeck = useCallback((dir: 1 | -1) => {
    setDeckOrder((prev) => {
      if (dir === -1) {
        const [first, ...rest] = prev;
        return first === undefined ? prev : [...rest, first];
      }
      const last = prev[prev.length - 1];
      return last === undefined ? prev : [last, ...prev.slice(0, -1)];
    });
  }, []);
  // Tocar na capa (ou no título) abre a edição dele: título, trilha,
  // estado e nota no mesmo item, sem adicionar de novo nem duplicar.
  const openEdit = useCallback((item: BacklogItem) => {
    if (item.id < 0) return; // linha temporária, servidor confirmando
    setStateMenu(null);
    setEditId(item.id);
    setEditTitle(item.title);
    setEditKind(
      KINDS.some((k) => k.value === item.kind) ? (item.kind as Kind) : "jogo",
    );
    setEditState(item.state);
    setEditNote(item.sub);
    setEditError("");
    setSheet("edit");
  }, []);
  // Tocar na pílula de estado abre o menu de captura rápida ancorado
  // nela — selecionar direto, sem avançar de um em um.
  const openStateMenu = useCallback((item: BacklogItem, anchor: HTMLElement) => {
    if (item.id < 0) return;
    // O palco (1036x720) é escalado pra caber na tela: converte o
    // retângulo visual da pílula pras coordenadas do palco, senão o
    // menu ancora deslocado conforme a escala do aparelho.
    const rect = anchor.getBoundingClientRect();
    const stage = stageRef.current?.getBoundingClientRect();
    const scale = stage && stage.width > 0 ? stage.width / 1036 : 1;
    const stageTop = stage?.top ?? 0;
    const stageRight = stage?.right ?? window.innerWidth;
    const stageBottom = stage?.bottom ?? window.innerHeight;
    const menuHeight = 232;
    const flipUp = rect.bottom + menuHeight * scale > stageBottom - 10;
    setStateMenu((current) =>
      current?.itemId === item.id
        ? null
        : {
            itemId: item.id,
            right: Math.max(10, (stageRight - rect.right) / scale),
            top: flipUp ? null : (rect.bottom - stageTop) / scale + 8,
            bottom: flipUp ? (stageBottom - rect.top) / scale + 8 : null,
          },
    );
  }, []);
  const openDetailInFeed = useCallback((id: number) => {
    setDetailId(id);
    setSheet("detail");
    setView("feed");
  }, []);
  const goBacklog = useCallback(() => {
    setSheet(null);
    setView("backlog");
  }, []);
  const undoRecCb = useCallback(
    (id: number) => undoRecDecision.mutate(id),
    [undoRecDecision.mutate],
  );
  const dismissNoticeCb = useCallback(
    (id: number) => dismissNoticeMut.mutate(id),
    [dismissNoticeMut.mutate],
  );
  const removeInterestCb = useCallback(
    (id: number) => {
      if (id < 0) return;
      removeInterestMut.mutate(id);
    },
    [removeInterestMut.mutate],
  );
  const removePickCb = useCallback(
    (pick: State["tastePicks"][number]) => {
      if (pick.id < 0) return;
      removePickMut.mutate(pick.id);
      showToast(`${pick.title} saiu do teu perfil de gosto.`);
    },
    // showToast só usa setters e o timer — estável na prática
    [removePickMut.mutate],
  );
  // Busca contextual: no Feed procura notícia/informação; no
  // Acompanhando procura título e rola a lista até a linha
  // destacando (editar é tocar na linha depois); no Hoje e no
  // Para você traz o cartão pra frente do deck/pilha. Em cache:
  // normalizar o texto de centenas de itens a cada render (mesmo
  // com o painel de busca fechado) era peso puro.
  const searchResults = useMemo(() => {
    const needle = normalizeText(searchText.trim());
    const matches = (text: string) =>
      !needle || normalizeText(text).includes(needle);
    if (view === "feed") {
      return (data?.feed ?? [])
        .filter((f) =>
          matches(
            `${f.title} ${f.sub} ${f.kicker} ${f.topicTitle ?? ""} ${CATEGORY_LABEL[f.category] ?? ""} ${f.text1}`,
          ),
        )
        .map((f) => ({
          key: `feed-${f.id}`,
          title: f.title,
          where: "FEED",
          sub: f.sub,
          item: f as FeedCard | BacklogItem | Recommendation,
          act: () => {
            setDetailId(f.id);
            setSheet("detail");
          },
        }));
    }
    if (view === "backlog") {
      return (data?.backlog ?? [])
        .filter((b) =>
          matches(
            `${b.title} ${b.kind} ${b.sub} ${(STATES[b.kind] ?? STATES.jogo)?.[b.state] ?? ""}`,
          ),
        )
        .map((b) => ({
          key: `backlog-${b.id}`,
          title: b.title,
          where: b.kind.toUpperCase(),
          sub: `${(STATES[b.kind] ?? STATES.jogo)?.[b.state] ?? ""}${b.sub ? ` · ${b.sub}` : ""}`,
          item: b as FeedCard | BacklogItem | Recommendation,
          act: () => {
            setFilter("tudo");
            setStateFilter(null);
            if (b.state === 2) setDoneOpen(true);
            setHighlightId(b.id);
            setSheet(null);
            setView("backlog");
          },
        }));
    }
    if (view === "recs") {
      return recQueue
        .filter((r) =>
          matches(`${r.title} ${r.kind} ${r.sub} ${r.basedOn ?? ""} ${r.why}`),
        )
        .map((r) => ({
          key: `rec-${r.id}`,
          title: r.title,
          where: "PARA VOCÊ",
          sub: r.sub,
          item: r as FeedCard | BacklogItem | Recommendation,
          act: () => {
            setRecFrontId(r.id);
            setSheet(null);
            setView("recs");
          },
        }));
    }
    return hojeCards
      .filter((c) => matches(`${c.title} ${c.sub} ${c.kicker}`))
      .map((c) => ({
        key: `hoje-${c.id}`,
        title: c.title,
        where: "HOJE",
        sub: c.sub,
        item: c as FeedCard | BacklogItem | Recommendation,
        act: () => {
          setDeckOrder((prev) => [c.id, ...prev.filter((id) => id !== c.id)]);
          setSheet(null);
          setView("decide");
        },
      }));
  }, [data?.feed, data?.backlog, view, searchText, recQueue, hojeCards]);

  const hojeIdsKey = hojeCards.map((c) => c.id).join(",");
  // Reconcilia a ordem do deck com os cartões válidos: mantém a rotação
  // que ele fez deslizando, entra cartão novo no fim, sai resolvido.
  useEffect(() => {
    const ids = hojeIdsKey ? hojeIdsKey.split(",").map(Number) : [];
    setDeckOrder((prev) => {
      const kept = prev.filter((id) => ids.includes(id));
      const added = ids.filter((id) => !kept.includes(id));
      const next = [...kept, ...added];
      return next.length === prev.length && next.every((id, i) => id === prev[i])
        ? prev
        : next;
    });
  }, [hojeIdsKey]);

  // menu do "+" fecha ao trocar de aba ou abrir qualquer painel
  useEffect(() => {
    setPlusMenuOpen(false);
    setFeedFilterOpen(false);
    setStateMenu(null);
  }, [view, sheet]);
  useEffect(() => {
    if (!stateMenu) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setStateMenu(null);
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [stateMenu]);
  // clique fora fecha o menu sem bloquear o alvo (lupa, sino etc.
  // continuam respondendo no mesmo toque)
  useEffect(() => {
    if (!plusMenuOpen) return;
    function onPointerDown(e: PointerEvent) {
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (
        target.closest(
          '.plus-menu, [aria-label="Adicionar título ou interesse"]',
        )
      )
        return;
      setPlusMenuOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setPlusMenuOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [plusMenuOpen]);
  // menu do filtro do Feed: mesmo fechamento do menu do "+"
  useEffect(() => {
    if (!feedFilterOpen) return;
    function onPointerDown(e: PointerEvent) {
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (target.closest(".feed-filter-wrap")) return;
      setFeedFilterOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setFeedFilterOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [feedFilterOpen]);

  // busca contextual no Acompanhando: rola a lista até a linha e
  // destaca — editar continua sendo tocar na linha, não abre direto
  useEffect(() => {
    if (highlightId === null || view !== "backlog" || sheet !== null) return;
    const timer = window.setTimeout(() => {
      const el = stageRef.current?.querySelector<HTMLElement>(
        `[data-backlog-row="${highlightId}"]`,
      );
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 90);
    const clear = window.setTimeout(() => setHighlightId(null), 2800);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(clear);
    };
  }, [highlightId, view, sheet]);

  if (state.isPending || !data) {
    return (
      <>
        <WaveBackground themeIdx={themeIdx} />
        <div className="vignette" />
        <main className="stage" ref={stageRef}>
          <div style={{ padding: 60, fontSize: 15, color: "#a7a7ad" }}>
            Abrindo teu hub…
          </div>
        </main>
      </>
    );
  }
  if (state.isError) {
    return (
      <>
        <WaveBackground themeIdx={themeIdx} />
        <div className="vignette" />
        <main className="stage" ref={stageRef}>
          <div style={{ padding: 60, fontSize: 15, color: "#f2f2f4" }}>
            Não consegui abrir o hub agora.{" "}
            <button
              type="button"
              onClick={() => state.refetch()}
              style={{ color: "var(--accent-bright, #5eead4)", fontWeight: 700 }}
            >
              Tentar de novo
            </button>
          </div>
        </main>
      </>
    );
  }

  const { profile, counts, points, level } = data;
  const countsByTrack: Record<TrackKey, number> = {
    anime: counts.anime,
    jogo: counts.jogo,
    filme: counts.filme,
    serie: counts.serie,
  };
  // título em uso: o escolhido, ou o mais alto conquistado até ele escolher
  let activeTitleId: string | null = profile.selectedTitle;
  if (!activeTitleId) {
    let bestTier = -1;
    for (const track of TRACKS) {
      const count = countsByTrack[track.key];
      RANGES.forEach((range, i) => {
        if (count >= range.min && i > bestTier) {
          bestTier = i;
          activeTitleId = `${track.key}-${i}`;
        }
      });
    }
  }
  const activeTitle = titleName(activeTitleId);

  const detail: FeedCard | undefined =
    data.feed.find((f) => f.id === detailId) ??
    data.history.find((f) => f.id === detailId);
  const hojeTop: FeedCard | undefined = deckCards[0] ?? hojeCards[0];
  const detailInQueue = detail
    ? backlogTitles.has(detail.backlogTitle ?? detail.title)
    : false;
  const editItem: BacklogItem | undefined = data.backlog.find(
    (b) => b.id === editId,
  );

  const feedFilterActive = feedTrackFilter !== "tudo" || feedTypeFilter !== "tudo";
  const feedFilterLabel = [
    feedTrackFilter !== "tudo"
      ? (KINDS.find((k) => k.value === feedTrackFilter)?.plural ?? feedTrackFilter)
      : null,
    feedTypeFilter !== "tudo"
      ? (FEED_TYPE_OPTIONS.find((o) => o.value === feedTypeFilter)?.label ??
        feedTypeFilter)
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const clearFeedFilter = () => {
    setFeedTrackFilter("tudo");
    setFeedTypeFilter("tudo");
  };

  function openInterest(prefill?: { kind?: Kind; polarity?: "quero-mais" | "evitar" }) {
    setInterestTag("");
    setInterestKind(prefill?.kind ?? "jogo");
    setInterestPolarity(prefill?.polarity ?? "quero-mais");
    setInterestError("");
    setSheet("interest");
  }

  function submitInterest() {
    if (!interestTag.trim()) {
      setInterestError("Escreve a tag do interesse pra adicionar.");
      return;
    }
    setInterestError("");
    addInterestMut.mutate({
      tag: interestTag.trim(),
      kind: interestKind,
      polarity: interestPolarity,
    });
  }

  function removeItem(item: BacklogItem) {
    removeBacklogItem.mutate(item);
    setToast(`${item.title} saiu do Acompanhando.`);
    setUndoRemove({ id: item.id, title: item.title, item });
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => {
      setToast("");
      setUndoRemove(null);
    }, 6000);
  }

  function submitEdit() {
    if (editId === null) return;
    if (!editTitle.trim()) {
      setEditError("Escreve o nome do título pra salvar.");
      return;
    }
    setEditError("");
    updateBacklogMut.mutate({
      id: editId,
      title: editTitle.trim(),
      kind: editKind,
      state: editState,
      note: editNote.trim(),
    });
  }

  function chooseState(item: BacklogItem, next: number) {
    setStateMenu(null);
    if (next === 2) setDoneOpen(true);
    setItemState(item, next);
  }

  function submitAdd() {
    if (!addTitle.trim()) {
      setAddError("Escreve o nome do título pra adicionar.");
      return;
    }
    setAddError("");
    addMyTitleMut.mutate({
      title: addTitle.trim(),
      kind: addKind,
      state: addState,
      note: addNote.trim(),
    });
  }

  function setItemState(item: BacklogItem, next: number) {
    if (item.state === next) return;
    setBacklogState.mutate({ id: item.id, state: next });
    const labels = STATES[item.kind] ?? STATES.jogo;
    showToast(
      next === 3
        ? `${item.title}: quero descobrir mais. Vou trazer novidades, curiosidades e similares.`
        : `${item.title} → ${labels?.[next] ?? ""}`,
    );
    if (next === 2) {
      window.setTimeout(
        () => showToast(`${item.title} concluído. Pontos e títulos atualizados.`),
        700,
      );
    }
  }

  const searchConfig = {
    feed: {
      placeholder: "Buscar notícias e informações no Feed",
      context: "Buscando em Feed — notícias, curiosidades e lançamentos.",
      empty: "Nada no Feed com esse nome. A busca é contextual — troca de aba pra buscar em outro lugar.",
    },
    backlog: {
      placeholder: "Buscar título no Acompanhando",
      context: "Buscando em Acompanhando — toca num título pra ir até a linha dele.",
      empty: "Nenhum título com esse nome no Acompanhando.",
    },
    recs: {
      placeholder: "Buscar recomendações",
      context: "Buscando em Para você — recomendações a partir do teu gosto.",
      empty: "Nenhuma recomendação na pilha com esse nome.",
    },
    decide: {
      placeholder: "Buscar nos cartões de hoje",
      context: "Buscando em Hoje — só o que acontece hoje de fato.",
      empty: "Nada de hoje com esse nome.",
    },
  }[view];
  const nextLevelPoints = 100 * level * level;
  const levelFloorPoints = 100 * (level - 1) * (level - 1);
  const levelProgress =
    nextLevelPoints > levelFloorPoints
      ? Math.min(100, ((points - levelFloorPoints) / (nextLevelPoints - levelFloorPoints)) * 100)
      : 100;

  return (
    <>
      <WaveBackground themeIdx={themeIdx} />
      <div className="vignette" />
      <div className="dim" aria-hidden="true" />

      <main className="stage" id="stage" ref={stageRef}>
        <header className="appbar">
          <button
            type="button"
            className="profile-btn"
            aria-label={`Perfil de ${profile.name}: títulos e conquistas`}
            onClick={() => openSheet("collection")}
          >
            <img
              src={gatoAvatarImg}
              alt="Gato tigrado, mascote do Hub"
              style={{ width: 25, height: 25, borderRadius: "50%", objectFit: "cover", background: "#2c2c2e" }}
            />
            <span>
              <span className="name" style={{ display: "block", fontSize: 13.5, fontWeight: 600, letterSpacing: ".01em", lineHeight: 1.15 }}>
                {profile.name}
              </span>
              <span className="subtitle-swap" aria-live="polite">
                <span className={`swap-line${showStats ? "" : " on"}`}>
                  {activeTitle ? (
                    <span className="title-name">{activeTitle}</span>
                  ) : (
                    "Sem título ainda — conclui algo pra desbloquear"
                  )}
                </span>
                <span className={`swap-line${showStats ? " on" : ""}`}>
                  Animes assistidos: <b>{counts.anime}</b> · Jogos zerados: <b>{counts.jogo}</b> · Filmes vistos: <b>{counts.filme}</b> · Séries terminadas: <b>{counts.serie}</b>
                </span>
              </span>
            </span>
          </button>
          <div className="appbar-right">
            <div className="clock">
              <span>{clock}</span>
              <span className="tz">{APP_TIME_ZONE_LABEL}</span>
            </div>
            <button
              type="button"
              className="icon-btn add-icon"
              aria-label="Adicionar título ou interesse"
              aria-haspopup="menu"
              aria-expanded={plusMenuOpen}
              onClick={(e) => {
                e.stopPropagation();
                setPlusMenuOpen((open) => !open);
              }}
            >
              {ICONS.plus}
            </button>
            {plusMenuOpen && (
              <>
                <div className="plus-menu" role="menu" aria-label="Captura rápida">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setPlusMenuOpen(false);
                      openAdd();
                    }}
                  >
                    <span className="mi">{ICONS.plus}</span>
                    <span>
                      <span className="mt">Adicionar título</span>
                      <span className="md">Jogo, filme, série ou anime pro Acompanhando</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setPlusMenuOpen(false);
                      openInterest();
                    }}
                  >
                    <span className="mi">{ICONS.tag}</span>
                    <span>
                      <span className="mt">Adicionar interesse (tag)</span>
                      <span className="md">Quero mais disso — ou evitar — por trilha</span>
                    </span>
                  </button>
                </div>
              </>
            )}
            <button
              type="button"
              className="icon-btn"
              aria-label={
                view === "backlog"
                  ? "Buscar título no Acompanhando"
                  : view === "feed"
                    ? "Buscar notícias no Feed"
                    : view === "recs"
                      ? "Buscar recomendações"
                      : "Buscar nos cartões de hoje"
              }
              onClick={() => {
                setSearchText("");
                openSheet("search");
              }}
            >
              {ICONS.search}
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label={data.unseenCount > 0 ? `Avisos: ${data.unseenCount} cartões novos` : "Avisos"}
              onClick={() => openSheet("notices")}
            >
              {ICONS.bell}
              {data.unseenCount > 0 && <span className="badge">{data.unseenCount}</span>}
            </button>
            <button type="button" className="icon-btn" aria-label="Histórico" onClick={() => openSheet("history")}>
              {ICONS.history}
            </button>
            <button type="button" className="icon-btn" aria-label="Ajustes" onClick={() => openSheet("settings")}>
              {ICONS.sliders}
            </button>
          </div>
        </header>

        <nav className="tabs" aria-label="Hub">
          <button type="button" className={`tab${view === "feed" ? " on" : ""}`} onClick={() => setView("feed")}>
            Feed <span className="count">{data.feed.length}</span>
          </button>
          <button type="button" className={`tab${view === "backlog" ? " on" : ""}`} onClick={() => setView("backlog")}>
            Acompanhando <span className="count">{data.backlog.length}</span>
          </button>
          <button type="button" className={`tab${view === "recs" ? " on" : ""}`} onClick={() => setView("recs")}>
            Para você
          </button>
          <button type="button" className={`tab${view === "decide" ? " on" : ""}`} onClick={() => setView("decide")}>
            Hoje
            {hojeCards.length > 0 && (
              <span className="count">{hojeCards.length}</span>
            )}
          </button>
        </nav>

        {/* ============ FEED ============ */}
        <section className={`view${view === "feed" ? " on" : ""}`} aria-label="Feed">
          <div className="view-head">
            <div>
              <h1>Hoje no teu feed</h1>
              <div className="sub">novidades, curiosidades e easter eggs do que tu acompanha</div>
            </div>
            <div className="head-actions">
              <button type="button" className="ghost-pill" onClick={() => openSheet("history")}>
                Histórico{data.history.length > 0 ? ` (${data.history.length})` : ""}
              </button>
              <div className="feed-filter-wrap">
                <div className={`feed-filter-pill${feedFilterActive ? " active" : ""}`}>
                  <button
                    type="button"
                    className="feed-filter-main"
                    aria-haspopup="menu"
                    aria-expanded={feedFilterOpen}
                    aria-label={
                      feedFilterActive
                        ? `Filtrar o feed — filtro ativo: ${feedFilterLabel}`
                        : "Filtrar o feed por trilha e tipo"
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      setFeedFilterOpen((open) => !open);
                    }}
                  >
                    {ICONS.filter}
                    {feedFilterActive ? feedFilterLabel : "Filtrar"}
                  </button>
                  {feedFilterActive && (
                    <button
                      type="button"
                      className="feed-filter-clear"
                      aria-label="Limpar filtro do feed"
                      onClick={(e) => {
                        e.stopPropagation();
                        clearFeedFilter();
                        setFeedFilterOpen(false);
                      }}
                    >
                      {ICONS.x}
                    </button>
                  )}
                </div>
                {feedFilterOpen && (
                  <div className="feed-filter-menu" role="menu" aria-label="Filtrar o feed">
                    <div className="ffm-label">Trilha</div>
                    <div className="ffm-chips" role="group" aria-label="Filtrar por trilha">
                      {(
                        [
                          ["tudo", "Tudo"],
                          ["jogo", "Jogos"],
                          ["filme", "Filmes"],
                          ["série", "Séries"],
                          ["anime", "Animes"],
                        ] as Array<[string, string]>
                      ).map(([value, label]) => {
                        const count = feedFilterCounts?.byTrack[value] ?? 0;
                        return (
                          <button
                            key={value}
                            type="button"
                            className={`chip${feedTrackFilter === value ? " on" : ""}`}
                            aria-pressed={feedTrackFilter === value}
                            aria-label={`${label}, ${count} cartões`}
                            onClick={() => setFeedTrackFilter(value)}
                          >
                            {label} <span className="chip-count">{count}</span>
                          </button>
                        );
                      })}
                    </div>
                    <div className="ffm-label">Tipo</div>
                    <div className="ffm-chips" role="group" aria-label="Filtrar por tipo">
                      {FEED_TYPE_OPTIONS.map((option) => {
                        const count = feedFilterCounts?.byType[option.value] ?? 0;
                        return (
                          <button
                            key={option.value}
                            type="button"
                            className={`chip${feedTypeFilter === option.value ? " on" : ""}`}
                            aria-pressed={feedTypeFilter === option.value}
                            aria-label={`${option.label}, ${count} cartões`}
                            onClick={() => setFeedTypeFilter(option.value)}
                          >
                            {option.label} <span className="chip-count">{count}</span>
                          </button>
                        );
                      })}
                    </div>
                    {feedFilterActive && (
                      <button
                        type="button"
                        className="ffm-clear"
                        onClick={() => {
                          clearFeedFilter();
                          setFeedFilterOpen(false);
                        }}
                      >
                        Limpar filtro
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
          {filteredFeed.length === 0 && feedFilterActive ? (
            <div className="feed-empty">
              <p>Nenhum cartão de {feedFilterLabel} por aqui agora.</p>
              <button type="button" className="ghost-pill" onClick={clearFeedFilter}>
                Limpar filtro
              </button>
            </div>
          ) : (
          <CardRow
            key={`feed-${feedTrackFilter}-${feedTypeFilter}`}
            label="Cartões do feed"
          >
            {filteredFeed.map((card) => (
              <FeedCardView
                key={card.id}
                card={card}
                already={backlogTitles.has(card.backlogTitle ?? card.title)}
                onOpen={openDetail}
                onAdd={addFromFeedCb}
                onReact={reactFeedCb}
              />
            ))}
            <AddCard
              title="Adicionar ao Acompanhando"
              text="Um jogo, anime, filme ou série que tu quer, já viu ou quer descobrir mais. Daí ramificam novidades e similares aqui."
              onClick={openAdd}
            />
          </CardRow>
          )}
          {data.notices.length > 0 && (
            <div className="avisos">
              {data.notices.slice(-4).map((notice) => (
                <div className="aviso" key={notice.id}>
                  <span className="when">{notice.whenLabel}</span>
                  <span className="what">{notice.what}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* ============ ACOMPANHANDO: lista da primeira prévia, visual atual ============ */}
        <section className={`view${view === "backlog" ? " on" : ""}`} aria-label="Acompanhando">
          <div className="view-head acomp-head">
            <div>
              <h1>Acompanhando</h1>
              <div className="sub">
                {data.backlog.length} títulos · {kindCounts.jogo ?? 0} jogos ·{" "}
                {kindCounts.filme ?? 0} filmes · {kindCounts.anime ?? 0} animes ·{" "}
                {kindCounts["série"] ?? 0} séries
              </div>
            </div>
            <div className="acomp-head-right">
              <div className="filters" role="group" aria-label="Filtrar por trilha">
                {(
                  [
                    ["tudo", "Tudo", data.backlog.length],
                    ["jogo", "Jogos", kindCounts.jogo ?? 0],
                    ["filme", "Filmes", kindCounts.filme ?? 0],
                    ["anime", "Animes", kindCounts.anime ?? 0],
                    ["série", "Séries", kindCounts["série"] ?? 0],
                  ] as Array<[string, string, number]>
                ).map(([value, label, count]) => (
                  <button
                    key={value}
                    type="button"
                    className={`chip${filter === value ? " on" : ""}`}
                    aria-pressed={filter === value}
                    aria-label={`${label}, ${count} títulos`}
                    onClick={() => setFilter(value)}
                  >
                    {label} <span className="chip-count">{count}</span>
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="ghost-pill sort-pill"
                aria-label={`Ordenar: ${sortMode === "recentes" ? "recentes" : sortMode === "a-z" ? "A–Z" : "estado"}. Tocar pra alternar`}
                onClick={() =>
                  setSortMode((mode) =>
                    mode === "recentes" ? "a-z" : mode === "a-z" ? "estado" : "recentes",
                  )
                }
              >
                {ICONS.sort}
                Ordenar: {sortMode === "recentes" ? "recentes" : sortMode === "a-z" ? "A–Z" : "estado"}
              </button>
            </div>
          </div>
          <div className="acomp-layout">
            <div className="acomp-main">
              {stateFilter !== null ? (
                acompGroups
                  .filter((group) => group.state === stateFilter)
                  .map((group) => (
                    <div key={group.state}>
                      <div className="group-head">
                        <h2>{group.label}</h2>
                        <span className="gn">{group.items.length}</span>
                      </div>
                      {group.items.length > 0 ? (
                        <div className="queue acomp-queue">
                          {group.items.map((item) => (
                            <BacklogRow
                              key={item.id}
                              item={item}
                              highlighted={highlightId === item.id}
                              onEdit={openEdit}
                              menuOpen={stateMenu?.itemId === item.id}
                              onStateMenu={openStateMenu}
                            />
                          ))}
                        </div>
                      ) : (
                        <div className="acomp-empty">Nada nesse estado aqui.</div>
                      )}
                    </div>
                  ))
              ) : (
                <>
                  {acompGroups
                    .filter((group) => group.state !== 2 && group.items.length > 0)
                    .map((group) => (
                      <div key={group.state}>
                        <div className="group-head">
                          <h2>{group.label}</h2>
                          <span className="gn">{group.items.length}</span>
                        </div>
                        <div className="queue acomp-queue">
                          {group.items.map((item) => (
                            <BacklogRow
                              key={item.id}
                              item={item}
                              highlighted={highlightId === item.id}
                              onEdit={openEdit}
                              menuOpen={stateMenu?.itemId === item.id}
                              onStateMenu={openStateMenu}
                            />
                          ))}
                        </div>
                      </div>
                    ))}
                  {acompGroups
                    .filter((group) => group.state !== 2)
                    .every((group) => group.items.length === 0) && (
                    <div className="acomp-empty">Nada em aberto aqui.</div>
                  )}
                  {acompGroups
                    .filter((group) => group.state === 2 && group.items.length > 0)
                    .map((group) => (
                      <div key={group.state}>
                        <button
                          type="button"
                          className={`done-bar${doneOpen ? " open" : ""}`}
                          aria-expanded={doneOpen}
                          onClick={() => setDoneOpen((open) => !open)}
                        >
                          <span>
                            <span className="dt">
                              Concluídos ({group.items.length}) — {doneOpen ? "recolher" : "ver todos"}
                            </span>
                            <span className="ds">Fora do caminho da rolagem, mas a um toque.</span>
                          </span>
                          <span className="done-chev" aria-hidden="true">⌄</span>
                        </button>
                        {doneOpen && (
                          <div className="queue acomp-queue done-queue">
                            {group.items.map((item) => (
                              <BacklogRow
                                key={item.id}
                                item={item}
                                highlighted={highlightId === item.id}
                                onEdit={openEdit}
                                menuOpen={stateMenu?.itemId === item.id}
                                onStateMenu={openStateMenu}
                              />
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                </>
              )}
              <p className="queue-note">
                Toque na pílula de estado pra escolher direto no menu.
                Toque na capa ou no título pra editar título, trilha, estado e nota.
              </p>
            </div>
            <aside className="side-panel resumo" aria-label="Resumo da fila">
              <h2>Resumo da fila</h2>
              <div className="resumo-sub">
                {filter === "tudo"
                  ? "Todos os títulos"
                  : `Só ${(KINDS.find((k) => k.value === filter)?.plural ?? filter).toLowerCase()}`}{" "}
                · toque num número pra filtrar
              </div>
              <div className="resumo-grid">
                {(
                  [
                    [0, "Quero"],
                    [1, "Em andamento"],
                    [3, "Descobrindo"],
                    [2, "Concluídos"],
                  ] as Array<[number, string]>
                ).map(([stateValue, label], index) => (
                  <button
                    key={stateValue}
                    type="button"
                    className={`resumo-cell${stateFilter === stateValue ? " on" : ""}`}
                    aria-pressed={stateFilter === stateValue}
                    aria-label={`Filtrar por ${label}`}
                    onClick={() =>
                      setStateFilter((current) =>
                        current === stateValue ? null : stateValue,
                      )
                    }
                  >
                    <span className="num">{resumoCounts[index] ?? 0}</span>
                    <span className="lbl">
                      <i className={`state-dot s${stateValue}`} aria-hidden="true" />
                      {label}
                    </span>
                  </button>
                ))}
              </div>
              <p className="resumo-hint">
                {stateFilter !== null
                  ? "Filtrando por esse estado. Toque de novo no número pra limpar."
                  : "Em andamento e quero primeiro; concluídos ficam recolhidos no fim da lista."}
              </p>
              <div className="resumo-foot">
                {activeTitle ? `Título em uso: ${activeTitle} · ` : ""}
                Nível {level} · {points} pontos
              </div>
            </aside>
          </div>
        </section>

        {/* menu de estado do Acompanhando, ancorado na pílula tocada;
            tocar fora fecha sem vazar o clique pro fundo */}
        {stateMenu &&
          (() => {
            const item = data.backlog.find((b) => b.id === stateMenu.itemId);
            if (!item) return null;
            const labels = STATE_PILL_LABELS[item.kind] ?? STATE_PILL_LABELS.jogo;
            return (
              <>
                <div
                  className="state-menu-backdrop"
                  aria-hidden="true"
                  onPointerDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setStateMenu(null);
                  }}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                />
                <div
                  className="state-menu"
                  role="menu"
                  aria-label={`Estado de ${item.title}`}
                  style={{
                    right: stateMenu.right,
                    top: stateMenu.top ?? undefined,
                    bottom: stateMenu.bottom ?? undefined,
                  }}
                >
                  <div className="sm-head">{item.title}</div>
                  {[0, 1, 3, 2].map((stateValue) => (
                    <button
                      key={stateValue}
                      type="button"
                      role="menuitemradio"
                      aria-checked={item.state === stateValue}
                      aria-label={`Marcar ${item.title} como ${labels?.[stateValue]}`}
                      className={`sm-item${item.state === stateValue ? " on" : ""}`}
                      onClick={() => chooseState(item, stateValue)}
                    >
                      <i className={`state-dot s${stateValue}`} aria-hidden="true" />
                      <span className="sm-label">{labels?.[stateValue]}</span>
                      {item.state === stateValue && (
                        <span className="sm-check" aria-hidden="true">✓</span>
                      )}
                    </button>
                  ))}
                </div>
              </>
            );
          })()}

        {/* ============ PARA VOCÊ: deck de match centralizado ============ */}
        <section
          className={`view rec-view${view === "recs" ? " on" : ""}${recQueue.length === 0 ? " is-empty" : ""}`}
          aria-label="Para você"
        >
          <div className="view-head">
            <div>
              <h1>Para você</h1>
              {recQueue.length > 0 && (
                <div className="sub">
                  Arrasta pra dar match: ← não · ↑ já vi · → quero ·{" "}
                  {recQueue.length}/{data?.recommendationLimit ?? 50} na pilha
                </div>
              )}
            </div>
            <div className="head-actions">
              <button type="button" className="ghost-pill" onClick={() => openSheet("history")}>
                Histórico
              </button>
            </div>
          </div>
          {recQueue.length === 0 ? (
            <div className="rec-empty">
              <h2>Opa, sem recomendações.</h2>
              <p>Sem recomendações por agora. Volte mais tarde</p>
              <button type="button" className="big-btn rec-back-btn" onClick={() => setView("feed")}>
                Voltar ao Feed
              </button>
            </div>
          ) : (
            <RecDeck
              queue={recQueue}
              positiveInterestTags={positiveInterestTags}
              onDecide={decideRecCb}
              onReact={reactRecCb}
            />
          )}
        </section>

        {/* ============ HOJE: recorte do feed, deck de baralho ============ */}
        <section className={`view${view === "decide" ? " on" : ""}`} aria-label="Hoje">
          <div className="decide-layout">
            <HojeDeck cards={deckCards} onRotate={rotateDeck} onOpen={openDetail} />
            <div className="decide-panel">
              <h1>Hoje</h1>
              {hojeTop ? (
                <>
                  <p className="hoje-headline">{hojeTop.title}</p>
                  <p>{hojeTop.text1 || hojeTop.sub}</p>
                  <p className="hoje-source">
                    {hojeTimeLabel(hojeTop)} ({APP_TIME_ZONE_LABEL})
                    {hojeTop.category === "compromisso"
                      ? " · da tua nota no Acompanhando"
                      : hojeTop.sourceLabel
                        ? ` · fonte: ${hojeTop.sourceLabel}`
                        : ""}
                  </p>
                  {(hojeTop.videoUrl || hojeTop.sourceUrl) && (
                    <div className="hoje-links">
                      {hojeTop.videoUrl && (
                        <a
                          className="video-tag"
                          href={videoHref(hojeTop.videoUrl)}
                          target="_blank"
                          rel="noreferrer"
                          aria-label={`Abrir ${hojeTop.videoLabel ?? "vídeo"} de ${hojeTop.title} no YouTube`}
                        >
                          ▶ Abrir no YouTube {ICONS.external}
                        </a>
                      )}
                      {hojeTop.sourceUrl && (
                        <a
                          className="source-tag"
                          href={hojeTop.sourceUrl}
                          target="_blank"
                          rel="noreferrer"
                          aria-label={`${hojeTop.linkLabel ?? "Ler a notícia completa"} — ${hojeTop.title}`}
                        >
                          {ICONS.external} <span>{hojeTop.sourceLabel ?? "fonte"}</span>
                        </a>
                      )}
                    </div>
                  )}
                  {deckCards.length > 1 && (
                    <div className="pool" aria-label="Cartões de hoje">
                      {deckCards.map((card, index) => (
                        <button
                          key={card.id}
                          type="button"
                          className={`p pool-btn${index === 0 ? " picked" : ""}`}
                          aria-label={`Ver ${card.title} no deck de hoje`}
                          onClick={() =>
                            setDeckOrder((prev) => [
                              card.id,
                              ...prev.filter((id) => id !== card.id),
                            ])
                          }
                        >
                          {card.backlogTitle ?? card.title}
                        </button>
                      ))}
                    </div>
                  )}
                  <button
                    type="button"
                    className="big-btn"
                    onClick={() =>
                      hojeActionMut.mutate({ feedCardId: hojeTop.id, action: "vou" })
                    }
                  >
                    {vouLabel(hojeTop)}
                  </button>
                  <div className="hoje-secondary">
                    <button
                      type="button"
                      className="ghost-btn"
                      onClick={() =>
                        hojeActionMut.mutate({ feedCardId: hojeTop.id, action: "dispensar" })
                      }
                    >
                      Dispensar
                    </button>
                    <button
                      type="button"
                      className="ghost-btn"
                      disabled={backlogTitles.has(
                        hojeTop.backlogTitle ?? hojeTop.title,
                      )}
                      onClick={() =>
                        hojeActionMut.mutate({ feedCardId: hojeTop.id, action: "lista" })
                      }
                    >
                      {backlogTitles.has(hojeTop.backlogTitle ?? hojeTop.title)
                        ? "Já tá na lista"
                        : "Adicionar ao backlog"}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <p>
                    Nada do teu feed acontece hoje de fato. O jornal continua
                    lá — passado, futuro e curiosidade — e quando algo for de
                    hoje, aparece aqui pra não passar batido.
                  </p>
                  <button type="button" className="big-btn" onClick={() => setView("feed")}>
                    Ver o feed
                  </button>
                </>
              )}
            </div>
          </div>
        </section>

        {/* bloqueador: com sheet aberto, clique fora dele fecha e não
            interage com o fundo (cartões, links, arrastar fileiras) */}
        {sheet !== null && (
          <div
            className="sheet-blocker"
            aria-hidden="true"
            onClick={() => setSheet(null)}
          />
        )}

        {/* ============ SHEET: detalhe do feed ============ */}
        <section
          className={`sheet${sheet === "detail" ? " open" : ""}`}
          role="dialog"
          aria-label="Detalhe"
          aria-hidden={sheet !== "detail"}
          {...(sheet !== "detail" ? { inert: true } : {})}
        >
          <div className="sheet-head">
            <h2>{detail && detail.status && detail.status.toLowerCase() !== "novo" ? `Feed · ${detail.status}` : "Feed"}</h2>
            <button type="button" className="pill right" onClick={() => setSheet(null)}>
              Fechar
            </button>
          </div>
          {detail && (
            <div className="sheet-body">
              <div className="detail-banner">
                {coverSrc(detail) ? (
                  <img src={coverSrc(detail) ?? undefined} alt={detail.title} />
                ) : (
                  <div className="art-empty">{detail.title}</div>
                )}
                <div className="caption">
                  <div className="kicker">{detail.kicker}</div>
                  <div className="t">{detail.title}</div>
                </div>
              </div>
              {(detail.videoUrl || detail.sourceUrl) && (
                <div className="detail-links">
                  {detail.videoUrl && (
                    <a
                      className="source-link video-source-link"
                      href={videoHref(detail.videoUrl)}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`Abrir ${detail.videoLabel ?? "vídeo"} de ${detail.title} no YouTube`}
                    >
                      <span>
                        <b>▶ {detail.videoLabel ?? "Vídeo"}</b>
                        <em>{youtubeId(detail.videoUrl) ? "abrir no YouTube" : "abrir o vídeo"}</em>
                      </span>
                      {ICONS.external}
                    </a>
                  )}
                  {detail.sourceUrl && (
                    <a
                      className="source-link"
                      href={detail.sourceUrl}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`${detail.linkLabel ?? "Ler a notícia completa"} — ${detail.title}`}
                    >
                      <span>
                        <b>{detail.linkLabel ?? "Ler a notícia completa"}</b>
                        {detail.sourceLabel && <em>na {detail.sourceLabel}</em>}
                      </span>
                      {ICONS.external}
                    </a>
                  )}
                </div>
              )}
              <div className="detail-reactions">
                <span>
                  {detail.archivedAt
                    ? "No teu histórico — curtido ou interagido, fica guardado pra rever."
                    : "Curtir guarda no histórico depois de um dia; coração partido some e eu trago menos disso."}
                </span>
                <ReactionButtons
                  title={detail.title}
                  reaction={detail.reaction}
                  onReact={(reaction) => reactFeed.mutate({ id: detail.id, reaction })}
                />
              </div>
              {detail.text1 && <p className="detail-text">{detail.text1}</p>}
              {detail.text2 && <p className="detail-text">{detail.text2}</p>}
              {detail.facts.length > 0 && (
                <>
                  <div className="section-label">No teu hub</div>
                  <div className="group">
                    {detail.facts.map(([label, value]) => (
                      <div className="row" key={label}>
                        <span>{label}</span>
                        <span className="value">{value}</span>
                      </div>
                    ))}
                  </div>
                </>
              )}
              <div className="section-label">No Acompanhando, isso é…</div>
              <div className="detail-states">
                {[0, 1, 2, 3].map((stateValue) => {
                  const kind = detail.backlogKind ?? "jogo";
                  const labels = STATES_SHORT[kind] ?? STATES_SHORT.jogo;
                  return (
                    <button
                      key={stateValue}
                      type="button"
                      className={`state-chip s${stateValue}`}
                      aria-label={`Marcar ${detail.backlogTitle ?? detail.title} como ${labels?.[stateValue]}`}
                      onClick={() => {
                        // salva e fica no Feed, rolando de onde estava —
                        // o toast confirma que entrou no Acompanhando
                        addFromFeed.mutate({ feedCardId: detail.id, state: stateValue });
                        setSheet(null);
                      }}
                    >
                      {stateValue === 3 && ICONS.eye}
                      {labels?.[stateValue]}
                    </button>
                  );
                })}
              </div>
              <p className="footnote">
                {detailInQueue
                  ? "Já tá no Acompanhando — tocar num estado só atualiza. “Descobrir mais” faz eu trazer novidades, curiosidades e easter eggs dele no feed."
                  : "Entra no Acompanhando e vira pauta: novidades e curiosidades no feed, similares na aba Para você."}
              </p>
            </div>
          )}
        </section>

        {/* ============ SHEET: histórico global ============ */}
        <HistorySheet
          open={sheet === "history"}
          recommendationHistory={data.recommendationHistory}
          history={data.history}
          onClose={closeSheet}
          onUndo={undoRecCb}
          onOpenDetail={openDetail}
        />

        {/* ============ SHEET: busca contextual ============ */}
        <section
          className={`sheet${sheet === "search" ? " open" : ""}`}
          role="dialog"
          aria-label="Buscar"
          aria-hidden={sheet !== "search"}
          {...(sheet !== "search" ? { inert: true } : {})}
        >
          <div className="sheet-head">
            <h2>Buscar</h2>
            <button type="button" className="pill right" onClick={() => setSheet(null)}>
              Fechar
            </button>
          </div>
          <div className="sheet-body">
            <input
              className="search-input"
              placeholder={searchConfig.placeholder}
              {...FIELDS.addMyTitle.title}
              aria-label={searchConfig.placeholder}
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
            />
            <p className="search-context">{searchConfig.context}</p>
            <div className="section-label">
              {searchText.trim()
                ? `${searchResults.length} resultado${searchResults.length === 1 ? "" : "s"}`
                : "Tudo neste contexto"}
            </div>
            <div className="group">
              {searchResults.map((result) => (
                <SearchResultRow key={result.key} result={result} />
              ))}
              {searchResults.length === 0 &&
                (view === "backlog" && searchText.trim() ? (
                  <button
                    type="button"
                    className="row"
                    onClick={() => openAdd({ title: searchText.trim() })}
                  >
                    <span>
                      {searchConfig.empty} Adicionar “{searchText.trim()}” ao Acompanhando
                    </span>
                    <span className="value">{ICONS.plus}</span>
                  </button>
                ) : (
                  <div className="row">
                    <span>{searchConfig.empty}</span>
                  </div>
                ))}
            </div>
          </div>
        </section>

        {/* ============ SHEET: avisos ============ */}
        <NoticesSheet
          open={sheet === "notices"}
          feed={data.feed}
          following={following}
          history={data.history}
          notices={data.notices}
          onClose={closeSheet}
          onOpenDetailInFeed={openDetailInFeed}
          onOpenDetail={openDetail}
          onGoBacklog={goBacklog}
          onDismissNotice={dismissNoticeCb}
        />

        {/* ============ SHEET: títulos e conquistas ============ */}
        <section
          className={`sheet wide${sheet === "collection" ? " open" : ""}`}
          role="dialog"
          aria-label="Pontos, títulos e conquistas"
          aria-hidden={sheet !== "collection"}
          {...(sheet !== "collection" ? { inert: true } : {})}
        >
          <div className="sheet-head">
            <h2>Títulos e conquistas</h2>
            <button type="button" className="pill right" onClick={() => setSheet(null)}>
              Pronto
            </button>
          </div>
          <div className="sheet-body">
            <div className="points-head">
              <img src={gatoAvatarImg} alt="Gato tigrado, mascote do Hub" />
              <div>
                <div className="level">
                  {profile.name} · Nível {level}
                </div>
                <div className="points-sub">
                  {points} pontos
                  {activeTitle ? ` · título em uso: ${activeTitle}` : ""}
                  {" · "}
                  faltam {Math.max(0, nextLevelPoints - points)} pro nível {level + 1}
                </div>
              </div>
            </div>
            <div className="points-bar" aria-hidden="true">
              <i style={{ width: `${levelProgress}%` }} />
            </div>
            <p className="footnote">
              Concluir dá pontos: jogo zerado 100, série terminada 80, anime assistido 60, filme visto 40.
              Escolher um título muda teu avatar — e vice-versa. A arte dos broches vem depois; por enquanto
              todos são o gato tigrado.
            </p>
            {TRACKS.map((track) => {
              const count = countsByTrack[track.key];
              return (
                <div key={track.key}>
                  <div className="section-label">
                    {track.label} · {count}
                  </div>
                  <div className="track-grid">
                    {track.titles.map((name, i) => {
                      const range = RANGES[i];
                      if (!range) return null;
                      const unlocked = count >= range.min;
                      const titleId = `${track.key}-${i}`;
                      const isActive = activeTitleId === titleId;
                      const tile = (
                        <>
                          <img src={gatoAvatarImg} alt="" />
                          <div className="t-name">{name}</div>
                          <div className="t-range">{range.label} concluídos</div>
                          {isActive ? (
                            <div className="t-active">EM USO</div>
                          ) : unlocked ? (
                            <div className="t-progress">usar este título</div>
                          ) : (
                            <div className="t-progress">
                              {ICONS.lock} {count} de {range.min}
                            </div>
                          )}
                        </>
                      );
                      return unlocked ? (
                        <button
                          key={titleId}
                          type="button"
                          className={`title-tile${isActive ? " active" : ""}`}
                          aria-label={`Usar o título ${name} como avatar`}
                          onClick={() => {
                            selectTitleMut.mutate(titleId);
                            showToast(`Título em uso: ${name}. Avatar atualizado.`);
                          }}
                        >
                          {tile}
                        </button>
                      ) : (
                        <div key={titleId} className="title-tile locked" aria-label={`${name}, bloqueado: ${count} de ${range.min}`}>
                          {tile}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* ============ SHEET: ajustes ============ */}
        <section
          className={`sheet${sheet === "settings" ? " open" : ""}`}
          role="dialog"
          aria-label="Ajustes"
          aria-hidden={sheet !== "settings"}
          {...(sheet !== "settings" ? { inert: true } : {})}
        >
          <div className="sheet-head">
            <h2>Ajustes</h2>
            <button type="button" className="pill right" onClick={() => setSheet(null)}>
              Pronto
            </button>
          </div>
          <div className="sheet-body">
            <div className="section-label">Aparência</div>
            <div className="group theme-group">
              <div className="theme-head">
                <span>Tema do fundo</span>
                <span className="value">{THEMES[themeIdx]?.name ?? "Teal Wave"}</span>
              </div>
              <div className="theme-grid" role="group" aria-label="Temas do fundo">
                {THEMES.map((theme, i) => (
                  <button
                    key={theme.name}
                    type="button"
                    className={`theme-swatch${i === themeIdx ? " on" : ""}`}
                    aria-pressed={i === themeIdx}
                    aria-label={`Tema ${theme.name}`}
                    onClick={() => setThemeMut.mutate(i)}
                  >
                    <span
                      className="theme-dot"
                      style={{ background: `linear-gradient(135deg, ${theme.accent}, ${theme.accent2})` }}
                      aria-hidden="true"
                    />
                    <span>{theme.name.replace(" Wave", "")}</span>
                  </button>
                ))}
              </div>
            </div>
            <p className="footnote">Onda de seda embaçada fluindo atrás de tudo — troca o tema e a cor acompanha o hub inteiro, luz dos botões inclusive. Fica salvo.</p>

            <div className="section-label">Acompanhamentos</div>
            <div className="group">
              {(
                [
                  ["lancamentos", "Avisos de lançamento"],
                  ["eventos", "Eventos acompanhados"],
                  ["remakes", "Remakes acompanhados"],
                ] as Array<[string, string]>
              ).map(([key, label]) => {
                const on = profile.toggles[key] ?? true;
                return (
                  <div className="row" key={key}>
                    <span>{label}</span>
                    <button
                      type="button"
                      className={`toggle${on ? " on" : ""}`}
                      role="switch"
                      aria-checked={on}
                      aria-label={label}
                      onClick={() => {
                        setToggleMut.mutate({ key, on: !on });
                        showToast(`${label} ${!on ? "ligado" : "desligado"}.`);
                      }}
                    >
                      <i />
                    </button>
                  </div>
                );
              })}
            </div>
            <p className="footnote">Cada acompanhamento vira cartão no feed quando sai novidade de verdade.</p>

            <div className="section-label">Perfil de gosto · teus interesses</div>
            <p className="footnote" style={{ marginTop: 0 }}>
              Tags manuais por trilha, sinal explícito pras recomendações sem depender
              de título no Acompanhando. <b className="pol-pos">Quero mais</b> recomenda
              a partir da tag · <b className="pol-neg">Evitar</b> afasta.
            </p>
            {(
              [
                ["jogo", "Jogos"],
                ["filme", "Filmes"],
                ["série", "Séries"],
                ["anime", "Animes"],
              ] as Array<[Kind, string]>
            ).map(([kind, label]) => (
              <div key={kind} className="interest-track">
                <h3>
                  {label} <span className="tk">interesses</span>
                </h3>
                {(
                  [
                    ["quero-mais", "Quero mais"],
                    ["evitar", "Evitar"],
                  ] as Array<["quero-mais" | "evitar", string]>
                ).map(([polarity, polarityLabel]) => (
                  <div key={polarity} className="tag-group">
                    <span className={`glabel ${polarity === "quero-mais" ? "pos" : "neg"}`}>
                      {polarityLabel}
                    </span>
                    <div className="tag-chips">
                      {data.interests
                        .filter(
                          (interest) =>
                            interest.kind === kind && interest.polarity === polarity,
                        )
                        .map((interest) => (
                          <InterestChip
                            key={interest.id}
                            interest={interest}
                            trackLabel={label}
                            onRemove={removeInterestCb}
                          />
                        ))}
                      <button
                        type="button"
                        className="add-tag-btn"
                        aria-label={`Adicionar tag em ${label}, ${polarityLabel}`}
                        onClick={() => openInterest({ kind, polarity })}
                      >
                        + tag
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ))}
            <div className="section-label">Tags do catálogo · só leitura</div>
            <div className="group">
              {tasteTags.length > 0 ? (
                <div className="taste-tags">
                  {tasteTags.map((tag) => (
                    <span className="tag" key={tag}>{tag}</span>
                  ))}
                </div>
              ) : (
                <div className="row">
                  <span>Nenhuma tag do catálogo ainda.</span>
                </div>
              )}
            </div>
            <div className="section-label">
              Títulos do perfil · {data.tastePicks.length}
            </div>
            {profileExpanded && (
              <>
                <input
                  className="search-input profile-search"
                  aria-label="Buscar título do perfil de gosto"
                  placeholder="Buscar título do perfil…"
                  value={profileSearch}
                  onChange={(e) => setProfileSearch(e.target.value)}
                />
                <div className="filters profile-filters" role="group" aria-label="Filtrar títulos do perfil por trilha">
                  {(
                    [
                      ["tudo", "Tudo"],
                      ["jogo", "Jogos"],
                      ["filme", "Filmes"],
                      ["anime", "Animes"],
                      ["série", "Séries"],
                    ] as Array<[string, string]>
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className={`chip${profileFilter === value ? " on" : ""}`}
                      aria-pressed={profileFilter === value}
                      onClick={() => setProfileFilter(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </>
            )}
            <div className="group">
              {profilePicks.map((pick) => (
                <TastePickRow
                  key={pick.id}
                  pick={pick}
                  showRemove={profileExpanded || data.tastePicks.length <= 8}
                  onRemove={removePickCb}
                />
              ))}
              {profileExpanded && profilePicks.length === 0 && (
                <div className="row">
                  <span>Nenhum título do perfil nesse filtro.</span>
                </div>
              )}
              {data.tastePicks.length === 0 && (
                <div className="row">
                  <span>Nenhum favorito ainda — o catálogo de boas-vindas semeia o perfil.</span>
                </div>
              )}
              {data.tastePicks.length > 8 && (
                <button
                  type="button"
                  className="row ver-todos"
                  aria-expanded={profileExpanded}
                  onClick={() => setProfileExpanded((expanded) => !expanded)}
                >
                  <span>
                    {profileExpanded
                      ? "Ver menos"
                      : `Ver todos (${data.tastePicks.length})`}
                  </span>
                  <span className="value">{profileExpanded ? "⌃" : "⌄"}</span>
                </button>
              )}
            </div>
            <p className="footnote">
              É esse perfil que alimenta a aba “Para você” e o feed — sem te prender numa vertente só.
              Cada quero, já vi ou não refina as próximas recomendações.
            </p>
            <button type="button" className="big-btn" onClick={() => openAdd()}>
              {ICONS.plus} Adicionar título ao Acompanhando
            </button>
            <button
              type="button"
              className="ghost-btn"
              onClick={() => resetOnboardingMut.mutate()}
            >
              Refazer o catálogo de boas-vindas
            </button>
          </div>
        </section>

        {/* ============ SHEET: adicionar interesse (tag) ============ */}
        <section
          className={`sheet${sheet === "interest" ? " open" : ""}`}
          role="dialog"
          aria-label="Adicionar interesse"
          aria-hidden={sheet !== "interest"}
          {...(sheet !== "interest" ? { inert: true } : {})}
        >
          <div className="sheet-head">
            <h2>Adicionar interesse</h2>
            <button type="button" className="pill right" onClick={() => setSheet(null)}>
              Fechar
            </button>
          </div>
          <div className="sheet-body">
            <p className="add-intro">
              Tag manual por trilha: <b className="pol-pos">Quero mais</b> recomenda a
              partir dela, sem depender de título no Acompanhando.{" "}
              <b className="pol-neg">Evitar</b> afasta esse tipo de recomendação.
            </p>
            <div className="section-label">Interesse (tag)</div>
            <input
              className="search-input"
              placeholder="Ex.: mundo aberto, terror psicológico, filme de guerra…"
              {...FIELDS.addManualInterest.tag}
              aria-label="Interesse (tag)"
              value={interestTag}
              onChange={(e) => {
                setInterestTag(e.target.value);
                if (interestError) setInterestError("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitInterest();
              }}
            />
            {interestError && (
              <p className="form-error" role="alert">{interestError}</p>
            )}
            <div className="section-label">Trilha</div>
            <div className="segmented" role="group" aria-label="Trilha do interesse">
              {(
                [
                  ["jogo", "Jogos"],
                  ["filme", "Filmes"],
                  ["série", "Séries"],
                  ["anime", "Animes"],
                ] as Array<[Kind, string]>
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className={`segment${interestKind === value ? " on" : ""}`}
                  aria-pressed={interestKind === value}
                  onClick={() => setInterestKind(value)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="section-label">Polaridade</div>
            <div className="segmented states" role="group" aria-label="Polaridade do interesse">
              <button
                type="button"
                className={`segment s1${interestPolarity === "quero-mais" ? " on" : ""}`}
                aria-pressed={interestPolarity === "quero-mais"}
                onClick={() => setInterestPolarity("quero-mais")}
              >
                Quero mais
              </button>
              <button
                type="button"
                className={`segment s3${interestPolarity === "evitar" ? " on" : ""}`}
                aria-pressed={interestPolarity === "evitar"}
                onClick={() => setInterestPolarity("evitar")}
              >
                Evitar
              </button>
            </div>
            <p className="footnote">
              {interestPolarity === "quero-mais"
                ? "Eu passo a recomendar a partir dessa tag nessa trilha — o motivo aparece no cartão do Para você."
                : "Eu paro de recomendar isso nessa trilha. Dá pra remover a tag quando quiser no Perfil de gosto."}
            </p>
            <button
              type="button"
              className="big-btn"
              disabled={addInterestMut.isPending}
              onClick={submitInterest}
            >
              {ICONS.tag} Adicionar interesse
            </button>
          </div>
        </section>

        {/* ============ SHEET: adicionar título ============ */}
        <section
          className={`sheet${sheet === "add" ? " open" : ""}`}
          role="dialog"
          aria-label="Adicionar título ao Acompanhando"
          aria-hidden={sheet !== "add"}
          {...(sheet !== "add" ? { inert: true } : {})}
        >
          <div className="sheet-head">
            <h2>Adicionar ao Acompanhando</h2>
            <button type="button" className="pill right" onClick={() => setSheet(null)}>
              Fechar
            </button>
          </div>
          <div className="sheet-body">
            <p className="add-intro">
              Uma série que tu quer ver, uma que tu já viu e lembrou, um filme que te
              interessou, o jogo que tu tá jogando… adiciona aqui e daqui a gente
              ramifica: similares na aba Para você, novidades, curiosidades e easter
              eggs no feed.
            </p>
            <div className="section-label">Nome do título</div>
            <input
              className="search-input"
              aria-label="Nome do título"
              placeholder="Ex.: nome da série, filme, anime ou jogo"
              {...FIELDS.addMyTitle.title}
              value={addTitle}
              onChange={(e) => {
                setAddTitle(e.target.value);
                if (addError) setAddError("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitAdd();
              }}
            />
            {addError && (
              <p className="form-error" role="alert">{addError}</p>
            )}
            {addTitle.trim() && backlogTitles.has(addTitle.trim()) && (
              <p className="footnote">Esse já tá no Acompanhando — salvar só atualiza trilha e estado.</p>
            )}
            <div className="section-label">Nota (opcional)</div>
            <input
              className="search-input"
              aria-label="Nota sobre o título"
              placeholder="Ex.: comprei ingresso pra sexta / quero ver por causa de…"
              {...FIELDS.addMyTitle.note}
              value={addNote}
              onChange={(e) => setAddNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitAdd();
              }}
            />
            <div className="section-label">Trilha</div>
            <div className="segmented" role="group" aria-label="Trilha do título">
              {KINDS.map((kind) => (
                <button
                  key={kind.value}
                  type="button"
                  className={`segment${addKind === kind.value ? " on" : ""}`}
                  aria-pressed={addKind === kind.value}
                  onClick={() => setAddKind(kind.value)}
                >
                  {kind.label}
                </button>
              ))}
            </div>
            <div className="section-label">Estado</div>
            <div className="segmented states" role="group" aria-label="Estado do título">
              {[0, 1, 2, 3].map((stateValue) => {
                const labels = STATES[addKind];
                return (
                  <button
                    key={stateValue}
                    type="button"
                    className={`segment s${stateValue}${addState === stateValue ? " on" : ""}`}
                    aria-pressed={addState === stateValue}
                    onClick={() => setAddState(stateValue)}
                  >
                    {stateValue === 3 && ICONS.eye}
                    {labels?.[stateValue]}
                  </button>
                );
              })}
            </div>
            <p className="footnote">
              {addState === 3
                ? "“Quero descobrir mais”: eu vou atrás de novidades, curiosidades e easter eggs dele pro feed, e de similares pra aba Para você."
                : addState === 1
                  ? "Em andamento: vira pauta do feed (novidades e easter eggs) e pauta pra similares."
                  : addState === 2
                    ? "Concluído: dá pontos, conta pros títulos e vira pauta pra similares."
                    : "Na fila: vira pauta pra similares e, quando algo dele for de hoje, aparece na aba Hoje."}
            </p>
            <button
              type="button"
              className="big-btn"
              disabled={addMyTitleMut.isPending}
              onClick={submitAdd}
            >
              {ICONS.plus}
              {addTitle.trim() && backlogTitles.has(addTitle.trim())
                ? "Atualizar no Acompanhando"
                : "Adicionar ao Acompanhando"}
            </button>
          </div>
        </section>

        {/* ============ SHEET: editar título do Acompanhando ============ */}
        <section
          className={`sheet${sheet === "edit" ? " open" : ""}`}
          role="dialog"
          aria-label={editItem ? `Editar ${editItem.title}` : "Editar título"}
          aria-hidden={sheet !== "edit"}
          {...(sheet !== "edit" ? { inert: true } : {})}
        >
          <div className="sheet-head">
            <h2>{editTitle.trim() || (editItem ? editItem.title : "Editar título")}</h2>
            <button type="button" className="pill right" onClick={() => setSheet(null)}>
              Fechar
            </button>
          </div>
          <div className="sheet-body">
            {editItem && (
              <>
                <p className="add-intro">
                  Edita aqui mesmo, sem adicionar de novo nem duplicar — inclusive a
                  trilha, se o título entrou na errada. A capa atual fica.
                </p>
                <div className="section-label">Nome do título</div>
                <input
                  className="search-input"
                  aria-label="Nome do título"
                  placeholder="Ex.: nome da série, filme, anime ou jogo"
                  {...FIELDS.updateBacklogItem.title}
                  value={editTitle}
                  onChange={(e) => {
                    setEditTitle(e.target.value);
                    if (editError) setEditError("");
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") submitEdit();
                  }}
                />
                <div className="section-label">Nota</div>
                <textarea
                  className="search-input note-input"
                  aria-label={`Nota sobre ${editItem.title}`}
                  placeholder="Ex.: comprei ingresso pra sexta · comprei o jogo, já tô jogando · quero ver por causa de…"
                  rows={3}
                  {...FIELDS.updateBacklogItem.note}
                  value={editNote}
                  onChange={(e) => {
                    setEditNote(e.target.value);
                    if (editError) setEditError("");
                  }}
                />
                <div className="section-label">Trilha</div>
                <div className="segmented" role="group" aria-label="Trilha do título">
                  {KINDS.map((kind) => (
                    <button
                      key={kind.value}
                      type="button"
                      className={`segment${editKind === kind.value ? " on" : ""}`}
                      aria-pressed={editKind === kind.value}
                      aria-label={`Trilha: ${kind.plural}`}
                      onClick={() => setEditKind(kind.value)}
                    >
                      {kind.label}
                    </button>
                  ))}
                </div>
                <div className="section-label">Estado</div>
                <div className="segmented states" role="group" aria-label="Estado do título">
                  {[0, 1, 2, 3].map((stateValue) => {
                    const labels = STATES[editKind] ?? STATES.jogo;
                    return (
                      <button
                        key={stateValue}
                        type="button"
                        className={`segment s${stateValue}${editState === stateValue ? " on" : ""}`}
                        aria-pressed={editState === stateValue}
                        onClick={() => setEditState(stateValue)}
                      >
                        {stateValue === 3 && ICONS.eye}
                        {labels?.[stateValue]}
                      </button>
                    );
                  })}
                </div>
                <p className="footnote">
                  Eu leio tua nota quando atualizo o feed e as recomendações. Se ela tiver um
                  compromisso com data — ingresso pra sexta, por exemplo — te aviso no feed dias
                  antes (o aviso some em 24h) e no dia ele aparece de novo, caindo na aba Hoje.
                </p>
                {editError && (
                  <p className="form-error" role="alert">{editError}</p>
                )}
                <button
                  type="button"
                  className="big-btn"
                  disabled={updateBacklogMut.isPending}
                  onClick={submitEdit}
                >
                  {ICONS.check} Salvar alterações
                </button>
                <button
                  type="button"
                  className="ghost-btn danger-btn"
                  aria-label={`Tirar ${editItem.title} do Acompanhando`}
                  onClick={() => {
                    setSheet(null);
                    removeItem(editItem);
                  }}
                >
                  {ICONS.trash} Tirar do Acompanhando
                </button>
              </>
            )}
          </div>
        </section>

        {/* ============ ONBOARDING ============ */}
        {!profile.onboarded && (
          <div className="onboarding" role="dialog" aria-label="Boas-vindas ao Hub">
            <div className="welcome">
              <img className="cat" src={gatoImg} alt="Gato tigrado, mascote do Hub" />
              <div>
                <h1>Bem-vindo ao teu hub, {onboardName.trim() || "Você"}.</h1>
                <p>
                  Aqui moram teu feed de novidades, tua fila de jogos e animes, recomendações
                  curadas pelo teu gosto e a aba Hoje, com o que do feed acontece hoje de fato. Pra começar do zero,
                  me mostra o que tu gosta — igual escolher favorito no streaming.
                </p>
                <div className="name-row">
                  <label htmlFor="onboard-name">Teu nome no perfil</label>
                  <input
                    id="onboard-name"
                    className="name-input"
                    {...FIELDS.completeOnboarding.name}
                    value={onboardName}
                    onChange={(e) => setOnboardName(e.target.value)}
                  />
                </div>
              </div>
            </div>
            <div className="catalog-label">Escolhe o que é a tua cara</div>
            <div className="catalog-sub">
              Toca nos títulos que tu gosta ou já viu. Isso vira teu perfil de gosto — e eu uso
              pra recomendar sem te prender numa vertente só, afinal tu é cheio de nuances.
            </div>
            <div className="catalog">
              {CATALOG.map((item) => {
                const on = pickedTitles.has(item.title);
                return (
                  <button
                    key={item.title}
                    type="button"
                    className={`pick${on ? " on" : ""}`}
                    aria-pressed={on}
                    aria-label={`${on ? "Desmarcar" : "Marcar"} ${item.title} como favorito`}
                    onClick={() =>
                      setPickedTitles((prev) => {
                        const next = new Set(prev);
                        if (next.has(item.title)) next.delete(item.title);
                        else next.add(item.title);
                        return next;
                      })
                    }
                  >
                    <span className="pick-art" aria-hidden="true">{item.title}</span>
                    <span className="check-badge">{ICONS.check}</span>
                    <span className="pick-meta" style={{ display: "block" }}>
                      <span className="pick-title" style={{ display: "block" }}>{item.title}</span>
                      <span className="pick-kind" style={{ display: "block" }}>{item.kind.toUpperCase()}</span>
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="start-row">
              <button
                type="button"
                className="start-btn"
                disabled={pickedTitles.size < 3 || completeOnboardingMut.isPending}
                onClick={() => completeOnboardingMut.mutate(pickedTitles)}
              >
                Criar meu perfil
              </button>
              <span className="picked-count">
                {pickedTitles.size < 3
                  ? `Escolhe pelo menos 3 — faltam ${3 - pickedTitles.size}.`
                  : `${pickedTitles.size} favoritos escolhidos. Bora.`}
              </span>
              <button
                type="button"
                style={{ marginLeft: "auto", fontSize: 12.5, color: "#8e8e94", fontWeight: 600, padding: 10 }}
                onClick={() => completeOnboardingMut.mutate(new Set())}
              >
                Pular por agora
              </button>
            </div>
          </div>
        )}
      </main>

      <div className={`toast${toast ? " show" : ""}`} role="status">
        <span>{toast}</span>
        {undoRemove && (
          <button
            type="button"
            className="toast-undo"
            aria-label={`Desfazer remoção de ${undoRemove.title}`}
            onClick={() =>
              restoreBacklogItem.mutate({
                id: undoRemove.id,
                item: undoRemove.item,
              })
            }
          >
            Desfazer
          </button>
        )}
      </div>
    </>
  );
}

// Cartão do feed memoizado: reagir num cartão, o relógio virar ou
// digitar num formulário não redesenha a fileira inteira — só o
// cartão que mudou (identidade preservada pelo patch otimista e
// pelo structural sharing da recarga).
const FeedCardView = memo(function FeedCardView({
  card,
  already,
  onOpen,
  onAdd,
  onReact,
}: {
  card: FeedCard;
  already: boolean;
  onOpen: (id: number) => void;
  onAdd: (feedCardId: number, state: number) => void;
  onReact: (id: number, reaction: "like" | "dislike" | null) => void;
}) {
  return (
    <article className="card" onClick={() => onOpen(card.id)}>
      <Art
        item={card}
        caption={
          <>
            <div className="game">{card.kicker}</div>
            <div className="ago">{card.ago}</div>
          </>
        }
      />
      <div className="meta">
        <div className="line">
          <span className="title">{card.title}</span>
          {card.status && card.status.toLowerCase() !== "novo" && (
            <span className="status">
              <i className={card.amber ? "amber" : undefined} />
              {card.status}
            </span>
          )}
        </div>
        <div className="card-links">
          {card.videoUrl && (
            <a
              className="video-tag"
              href={videoHref(card.videoUrl)}
              target="_blank"
              rel="noreferrer"
              aria-label={`Abrir ${card.videoLabel ?? "vídeo"} de ${card.title} no YouTube`}
              onClick={(e) => e.stopPropagation()}
            >
              ▶ Abrir no YouTube {ICONS.external}
            </a>
          )}
          {card.sourceUrl && (
            <a
              className="source-tag"
              href={card.sourceUrl}
              target="_blank"
              rel="noreferrer"
              aria-label={`${card.linkLabel ?? "Ler a notícia completa"} — ${card.title} (${card.sourceLabel ?? "fonte"})`}
              onClick={(e) => e.stopPropagation()}
            >
              {ICONS.external} <span>{card.sourceLabel ?? "fonte"}</span>
            </a>
          )}
        </div>
        <div className="sub">{card.sub}</div>
        <div className="card-tags">
          <span className="cat-tag">{CATEGORY_LABEL[card.category] ?? "Novidade"}</span>
          {card.topicTitle && card.topicTitle !== card.title && (
            <span className="topic-tag">sobre {card.topicTitle}</span>
          )}
          {!card.seen && <span className="new-tag">NOVO</span>}
        </div>
        <div className="actions">
          <button
            type="button"
            className={`round-btn${already ? " done" : ""}`}
            aria-label={`Mandar ${card.title} pra fila como quero`}
            onClick={(e) => {
              e.stopPropagation();
              onAdd(card.id, 0);
            }}
          >
            {already ? ICONS.check : ICONS.plus}
          </button>
          <button
            type="button"
            className="round-btn"
            aria-label={`Quero descobrir mais sobre ${card.title}`}
            onClick={(e) => {
              e.stopPropagation();
              onAdd(card.id, 3);
            }}
          >
            {ICONS.eye}
          </button>
          <span className="hint">{already ? "acompanhando" : "quero · descobrir"}</span>
          <ReactionButtons
            title={card.title}
            reaction={card.reaction}
            onReact={(reaction) => onReact(card.id, reaction)}
          />
        </div>
      </div>
    </article>
  );
});

// Deck Para você isolado: arrasto e voo moram aqui dentro, então
// mover o dedo redesenha só o deck — não as 162 linhas do
// Acompanhando, a fileira do Feed e os painéis fechados. Decidiu,
// o cartão voa e a decisão confirma na hora (otimista); o próximo
// já está liberado sem esperar o servidor.
const RecDeck = memo(function RecDeck({
  queue,
  positiveInterestTags,
  onDecide,
  onReact,
}: {
  queue: Recommendation[];
  positiveInterestTags: Set<string>;
  onDecide: (rec: Recommendation, decision: "quero" | "javi" | "nao") => void;
  onReact: (id: number, reaction: "like" | "dislike" | null) => void;
}) {
  const [drag, setDrag] = useState({ x: 0, y: 0 });
  const [fling, setFling] = useState<{
    id: number;
    decision: "quero" | "javi" | "nao";
    x: number;
    y: number;
  } | null>(null);
  const dragRef = useRef<{
    startX: number;
    startY: number;
    active: boolean;
    moved: boolean;
  }>({ startX: 0, startY: 0, active: false, moved: false });
  const top: Recommendation | undefined = queue[0];

  // esquerda Não, cima Já vi, direita Match/Quero. O cartão voa na
  // direção da decisão e só então grava o destino.
  function decide(decision: "quero" | "javi" | "nao") {
    if (!top || fling) return;
    const target = top;
    const fly =
      decision === "quero"
        ? { x: 620, y: drag.y }
        : decision === "nao"
          ? { x: -620, y: drag.y }
          : { x: drag.x, y: -560 };
    setFling({ id: target.id, decision, ...fly });
    window.setTimeout(() => {
      setFling(null);
      setDrag({ x: 0, y: 0 });
      onDecide(target, decision);
    }, 320);
  }
  function onPointerDown(e: React.PointerEvent) {
    if (fling) return;
    if ((e.target as Element).closest("button, a")) return;
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      active: true,
      moved: false,
    };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }
  function onPointerMove(e: React.PointerEvent) {
    if (!dragRef.current.active || fling) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    if (Math.abs(dx) > 6 || Math.abs(dy) > 6) dragRef.current.moved = true;
    setDrag({ x: dx, y: dy });
  }
  function onPointerUp() {
    if (!dragRef.current.active) return;
    dragRef.current.active = false;
    const { x, y } = drag;
    if (y <= -80 && Math.abs(y) > Math.abs(x) * 0.7) decide("javi");
    else if (x <= -80) decide("nao");
    else if (x >= 80) decide("quero");
    else setDrag({ x: 0, y: 0 });
  }

  return (
    <div className="rec-deck-wrap">
      <div className="rec-count" aria-live="polite">
        {queue.length}{" "}
        {queue.length === 1 ? "recomendação na pilha" : "recomendações na pilha"}
      </div>
      <div className="rec-deck" aria-label="Pilha de recomendações">
        {queue.slice(0, 3).map((rec, index) => {
          const isTop = index === 0;
          const flying = isTop && fling?.id === rec.id;
          const offset = flying
            ? { x: fling.x, y: fling.y }
            : isTop
              ? drag
              : { x: 0, y: 0 };
          const upDominant =
            offset.y < 0 && Math.abs(offset.y) > Math.abs(offset.x) * 0.7;
          const stamp = (decision: "quero" | "javi" | "nao") => {
            if (!isTop) return 0;
            if (flying) return fling.decision === decision ? 1 : 0;
            if (decision === "javi") return upDominant ? Math.min(1, -offset.y / 90) : 0;
            if (decision === "nao") return upDominant ? 0 : Math.min(1, -offset.x / 90);
            return upDominant ? 0 : Math.min(1, offset.x / 90);
          };
          return (
            <article
              key={rec.id}
              className={`card rec-deck-card${isTop ? " top" : ""}`}
              style={{
                zIndex: 10 - index,
                transform: isTop
                  ? `translate(${offset.x}px, ${offset.y}px) rotate(${offset.x / 18}deg)`
                  : `translateY(${index * 18}px) rotate(${index === 1 ? -1.4 : 1.4}deg) scale(${1 - index * 0.035})`,
                opacity: flying ? 0 : 1 - index * 0.16,
                transition:
                  isTop && dragRef.current.active && !flying
                    ? "none"
                    : "transform .34s cubic-bezier(.32,.72,.24,1), opacity .34s ease",
                touchAction: "none",
                pointerEvents: isTop ? "auto" : "none",
                willChange: isTop ? "transform" : undefined,
              }}
              aria-hidden={!isTop}
              onPointerDown={isTop ? onPointerDown : undefined}
              onPointerMove={isTop ? onPointerMove : undefined}
              onPointerUp={isTop ? onPointerUp : undefined}
              onPointerCancel={isTop ? onPointerUp : undefined}
            >
              <span
                className="rec-stamp stamp-nao"
                style={{ opacity: stamp("nao") }}
                aria-hidden="true"
              >
                Não
              </span>
              <span
                className="rec-stamp stamp-javi"
                style={{ opacity: stamp("javi") }}
                aria-hidden="true"
              >
                Já vi
              </span>
              <span
                className="rec-stamp stamp-quero"
                style={{ opacity: stamp("quero") }}
                aria-hidden="true"
              >
                Quero
              </span>
              <Art
                item={rec}
                caption={
                  <>
                    <div className="game">{rec.kicker}</div>
                    <div className="ago">{rec.sub}</div>
                  </>
                }
              />
              <div className="meta">
                <div className="line">
                  <span className="title">{rec.title}</span>
                  <ReactionButtons
                    title={rec.title}
                    reaction={rec.reaction}
                    onReact={(reaction) => onReact(rec.id, reaction)}
                  />
                </div>
                {rec.basedOn && (
                  <div className="based-on">
                    {positiveInterestTags.has(normalizeText(rec.basedOn))
                      ? `porque tu quer mais: ${rec.basedOn}`
                      : `porque tu acompanha ${rec.basedOn}`}
                  </div>
                )}
                <div className="why">{rec.why}</div>
                {(rec.videoUrl || rec.sourceUrl) && (
                  <div className="rec-deck-links">
                    {rec.videoUrl && (
                      <a
                        className="video-tag"
                        href={videoHref(rec.videoUrl)}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={`Abrir ${rec.videoLabel ?? "trailer"} de ${rec.title} no YouTube`}
                        onPointerDown={(e) => e.stopPropagation()}
                      >
                        ▶ Abrir no YouTube {ICONS.external}
                      </a>
                    )}
                    {rec.sourceUrl && (
                      <a
                        className="source-tag"
                        href={rec.sourceUrl}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={`${rec.linkLabel ?? "Ler mais"} — ${rec.title} (${rec.sourceLabel ?? "fonte"})`}
                        onPointerDown={(e) => e.stopPropagation()}
                      >
                        {ICONS.external} <span>{rec.sourceLabel ?? "fonte"}</span>
                      </a>
                    )}
                  </div>
                )}
              </div>
            </article>
          );
        })}
      </div>
      <div className="rec-deck-actions">
        <button
          type="button"
          className="deck-btn nao"
          aria-label={`Não quero ${top?.title ?? "recomendação"} — vai pra lista de evitar`}
          disabled={!top || fling !== null}
          onClick={() => decide("nao")}
        >
          {ICONS.x} Não
        </button>
        <button
          type="button"
          className="deck-btn javi"
          aria-label={`Já vi ${top?.title ?? "recomendação"} — entra no Acompanhando como já vi`}
          disabled={!top || fling !== null}
          onClick={() => decide("javi")}
        >
          <span aria-hidden="true">↑</span> Já vi
        </button>
        <button
          type="button"
          className="deck-btn quero"
          aria-label={`Quero ${top?.title ?? "recomendação"} — match, entra no Acompanhando como quero`}
          disabled={!top || fling !== null}
          onClick={() => decide("quero")}
        >
          {ICONS.heart} Quero
        </button>
      </div>
      <p className="rec-hint">← esquerda: Não · ↑ cima: Já vi · → direita: Match / Quero</p>
    </div>
  );
});

// Deck do Hoje isolado, mesmo princípio: o arrasto redesenha só o
// baralho. Deslizar pra esquerda passa pro próximo e o atual vai
// pro fim da fila; pra direita o anterior volta. Circula até o
// primeiro de novo.
const HojeDeck = memo(function HojeDeck({
  cards,
  onRotate,
  onOpen,
}: {
  cards: FeedCard[];
  onRotate: (dir: 1 | -1) => void;
  onOpen: (id: number) => void;
}) {
  const [dragX, setDragX] = useState(0);
  const [fling, setFling] = useState<0 | 1 | -1>(0);
  const dragRef = useRef<{ startX: number; active: boolean; moved: boolean }>({
    startX: 0,
    active: false,
    moved: false,
  });

  function doFling(dir: 1 | -1) {
    if (cards.length < 2 || fling !== 0) return;
    setFling(dir);
    window.setTimeout(() => {
      onRotate(dir);
      setDragX(0);
      setFling(0);
    }, 230);
  }
  function onPointerDown(e: React.PointerEvent) {
    dragRef.current = { startX: e.clientX, active: true, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }
  function onPointerMove(e: React.PointerEvent) {
    if (!dragRef.current.active) return;
    const dx = e.clientX - dragRef.current.startX;
    if (Math.abs(dx) > 6) dragRef.current.moved = true;
    setDragX(dx);
  }
  function onPointerUp() {
    if (!dragRef.current.active) return;
    dragRef.current.active = false;
    if (dragX <= -80) doFling(-1);
    else if (dragX >= 80) doFling(1);
    else setDragX(0);
  }

  return (
    <div className="deck" aria-label="Cartões de hoje">
      {cards.length > 0 ? (
        cards.slice(0, 3).map((card, index) => {
          const isTop = index === 0;
          const offset = isTop
            ? fling !== 0
              ? fling * 460
              : dragX
            : index * 14;
          return (
            <article
              key={card.id}
              className={`card decide-card deck-card${isTop ? " top" : ""}`}
              style={{
                zIndex: 10 - index,
                transform: isTop
                  ? `translateX(${offset}px) rotate(${offset / 28}deg)`
                  : `translate(${offset}px, ${index * 10}px) rotate(${index * 2.2}deg) scale(${1 - index * 0.035})`,
                opacity: isTop && fling !== 0 ? 0.25 : 1 - index * 0.18,
                transition:
                  dragRef.current.active && isTop
                    ? "none"
                    : "transform .28s cubic-bezier(.32,.72,.24,1), opacity .28s ease",
                touchAction: "pan-y",
                cursor: isTop && cards.length > 1 ? "grab" : undefined,
                willChange: isTop ? "transform" : undefined,
              }}
              aria-hidden={!isTop}
              onPointerDown={isTop ? onPointerDown : undefined}
              onPointerMove={isTop ? onPointerMove : undefined}
              onPointerUp={isTop ? onPointerUp : undefined}
              onPointerCancel={isTop ? onPointerUp : undefined}
              onClick={() => {
                if (!isTop || dragRef.current.moved) return;
                onOpen(card.id);
              }}
            >
              <Art
                item={card}
                caption={
                  <>
                    <div className="game">{card.kicker}</div>
                    <div className="ago">{hojeTimeLabel(card)}</div>
                  </>
                }
              />
              <div className="meta">
                <div className="line">
                  <span className="title">{card.title}</span>
                  <span className="status">
                    <i className="amber" />
                    Hoje
                  </span>
                </div>
                <div className="sub">{card.sub}</div>
              </div>
            </article>
          );
        })
      ) : (
        <article className="card decide-card">
          <div className="art">
            <div className="art-empty">Nada de hoje</div>
          </div>
          <div className="meta">
            <div className="line"><span className="title">Hoje tá limpo</span></div>
            <div className="sub">Nenhum cartão do feed acontece hoje.</div>
          </div>
        </article>
      )}
      {cards.length > 1 && (
        <div className="deck-nav">
          <button
            type="button"
            className="deck-arrow"
            aria-label="Cartão anterior de hoje"
            onClick={() => doFling(1)}
          >
            {ICONS.chevL}
          </button>
          <span className="deck-count" aria-live="polite">
            {cards.length} de hoje · desliza pra passar
          </span>
          <button
            type="button"
            className="deck-arrow"
            aria-label="Próximo cartão de hoje"
            onClick={() => doFling(-1)}
          >
            {ICONS.chevR}
          </button>
        </div>
      )}
    </div>
  );
});

// Painel do Histórico memoizado: continua montado como sempre
// (animação e geometria intactas), mas as ~150 decisões não
// redesenham quando outra coisa muda na tela.
const HistorySheet = memo(function HistorySheet({
  open,
  recommendationHistory,
  history,
  onClose,
  onUndo,
  onOpenDetail,
}: {
  open: boolean;
  recommendationHistory: Recommendation[];
  history: FeedCard[];
  onClose: () => void;
  onUndo: (id: number) => void;
  onOpenDetail: (id: number) => void;
}) {
  return (
    <section
      className={`sheet${open ? " open" : ""}`}
      role="dialog"
      aria-label="Histórico"
      aria-hidden={!open}
      {...(!open ? { inert: true } : {})}
    >
      <div className="sheet-head">
        <h2>Histórico</h2>
        <button type="button" className="pill right" onClick={onClose}>
          Fechar
        </button>
      </div>
      <div className="sheet-body">
        <div className="section-label">Decisões do Para você</div>
        <div className="group">
          {recommendationHistory.map((rec) => {
            const src = coverSrc(rec);
            const decisionLabel =
              rec.answer === "quero"
                ? "Match · Quero"
                : rec.answer === "javi"
                  ? "Já vi"
                  : rec.answer === "nao"
                    ? "Não · lista de evitar"
                    : "Descobrir mais";
            return (
              <div key={rec.id} className="qrow history-row">
                {src ? <img src={src} alt="" /> : <span className="thumb-empty">{rec.title.slice(0, 1)}</span>}
                <span className="info">
                  <span className="t" style={{ display: "block" }}>{rec.title}</span>
                  <span className={`s decision-${rec.answer ?? ""}`} style={{ display: "block" }}>
                    {decisionLabel}
                    {rec.answeredAt ? ` · ${formatAppTime(rec.answeredAt)}` : ""}
                  </span>
                </span>
                <button
                  type="button"
                  className="undo-btn"
                  aria-label={`Desfazer decisão de ${rec.title}`}
                  onClick={() => onUndo(rec.id)}
                >
                  Desfazer
                </button>
              </div>
            );
          })}
          {recommendationHistory.length === 0 && (
            <div className="row">
              <span>Nenhuma decisão no Para você ainda.</span>
            </div>
          )}
        </div>
        <div className="section-label">Cartões curtidos e interagidos</div>
        <p className="footnote" style={{ marginTop: 0 }}>
          Cartões que tu curtiu ou interagiu (quero / descobrir mais) saem do
          feed depois de um dia e ficam guardados aqui pra rever quando quiser.
        </p>
        <div className="group" style={{ marginTop: 10 }}>
          {history.map((card) => {
            const src = coverSrc(card);
            return (
              <button
                key={card.id}
                type="button"
                className="qrow search-result"
                onClick={() => onOpenDetail(card.id)}
              >
                {src ? <img src={src} alt="" /> : <span className="thumb-empty">{card.title.slice(0, 1)}</span>}
                <span className="info">
                  <span className="t" style={{ display: "block" }}>{card.title}</span>
                  <span className="s" style={{ display: "block" }}>{card.sub}</span>
                </span>
                <span className="where">
                  {card.videoUrl ? "▶ " : ""}{card.sourceUrl ? "↗ " : ""}{CATEGORY_LABEL[card.category] ?? "Novidade"}
                </span>
              </button>
            );
          })}
          {history.length === 0 && (
            <div className="row">
              <span>Nada por aqui ainda — curte um cartão do feed que ele vem pra cá depois de um dia.</span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
});

// Painel de Avisos memoizado, mesmo princípio do Histórico.
const NoticesSheet = memo(function NoticesSheet({
  open,
  feed,
  following,
  history,
  notices,
  onClose,
  onOpenDetailInFeed,
  onOpenDetail,
  onGoBacklog,
  onDismissNotice,
}: {
  open: boolean;
  feed: FeedCard[];
  following: BacklogItem[];
  history: FeedCard[];
  notices: State["notices"];
  onClose: () => void;
  onOpenDetailInFeed: (id: number) => void;
  onOpenDetail: (id: number) => void;
  onGoBacklog: () => void;
  onDismissNotice: (id: number) => void;
}) {
  return (
    <section
      className={`sheet${open ? " open" : ""}`}
      role="dialog"
      aria-label="Avisos"
      aria-hidden={!open}
      {...(!open ? { inert: true } : {})}
    >
      <div className="sheet-head">
        <h2>Avisos</h2>
        <button type="button" className="pill right" onClick={onClose}>
          Fechar
        </button>
      </div>
      <div className="sheet-body">
        <div className="section-label">Cartões do feed</div>
        <div className="group">
          {feed.map((card) => (
            <button
              key={card.id}
              type="button"
              className="row"
              onClick={() => onOpenDetailInFeed(card.id)}
            >
              <span>
                {card.title}
                {!card.seen && (
                  <span style={{ color: "#ff6961", fontWeight: 800, fontSize: 10, marginLeft: 8 }}>
                    NOVO
                  </span>
                )}
              </span>
              <span className="value">{card.status.toLowerCase() === "novo" ? "" : card.status}</span>
            </button>
          ))}
          {feed.length === 0 && (
            <div className="row"><span>Nenhum cartão ainda.</span></div>
          )}
        </div>
        <div className="section-label">Tu acompanha (feed e similares saem daqui)</div>
        <div className="group">
          {following.map((item) => (
            <button
              key={item.id}
              type="button"
              className="row"
              onClick={onGoBacklog}
            >
              <span>{item.title}</span>
              <span className="value">
                {(STATES[item.kind] ?? STATES.jogo)?.[item.state]}
              </span>
            </button>
          ))}
          {following.length === 0 && (
            <div className="row">
              <span>Nada acompanhando ainda — marca algo como jogando/assistindo ou descobrir mais.</span>
            </div>
          )}
        </div>
        {history.length > 0 && (
          <>
            <div className="section-label">Histórico (curtidos e interagidos)</div>
            <div className="group">
              {history.slice(0, 6).map((card) => (
                <button
                  key={card.id}
                  type="button"
                  className="row"
                  onClick={() => onOpenDetail(card.id)}
                >
                  <span>{card.title}</span>
                  <span className="value">{card.status.toLowerCase() === "novo" ? "" : card.status}</span>
                </button>
              ))}
            </div>
          </>
        )}
        <div className="section-label">Acompanhamentos</div>
        <div className="group">
          {notices.map((notice) => (
            <div className="row" key={notice.id}>
              <span>{notice.what}</span>
              <span className="value">
                {notice.whenLabel}
                <button
                  type="button"
                  className="remove-pick"
                  aria-label={`Dispensar aviso: ${notice.what}`}
                  onClick={() => onDismissNotice(notice.id)}
                >
                  dispensar
                </button>
              </span>
            </div>
          ))}
          {notices.length === 0 && (
            <div className="row"><span>Nenhum acompanhamento ativo.</span></div>
          )}
        </div>
        <p className="footnote">
          Cartão novo só acende este sino — nada cai no chat. Cada cartão fica um dia no feed: curtido ou interagido vai pro histórico, sem interação some sem virar sinal negativo, coração partido some e eu aprendo a trazer menos daquilo. A aba Hoje é o recorte do feed com o que acontece hoje de fato — cartão com data futura fica até o dia dele.
        </p>
      </div>
    </section>
  );
});

type SearchResult = {
  key: string;
  title: string;
  where: string;
  sub: string;
  item: FeedCard | BacklogItem | Recommendation;
  act: () => void;
};

const SearchResultRow = memo(function SearchResultRow({
  result,
}: {
  result: SearchResult;
}) {
  const src = coverSrc(result.item);
  return (
    <button
      type="button"
      className="qrow search-result"
      onClick={result.act}
    >
      {src ? <img src={src} alt="" /> : <span className="thumb-empty">{result.title.slice(0, 1)}</span>}
      <span className="info">
        <span className="t" style={{ display: "block" }}>{result.title}</span>
        <span className="s" style={{ display: "block" }}>{result.sub}</span>
      </span>
      <span className="where">{result.where}</span>
    </button>
  );
});

const InterestChip = memo(function InterestChip({
  interest,
  trackLabel,
  onRemove,
}: {
  interest: State["interests"][number];
  trackLabel: string;
  onRemove: (id: number) => void;
}) {
  return (
    <span
      className={`tag-chip ${interest.polarity === "quero-mais" ? "pos" : "neg"}`}
    >
      {interest.tag}
      <button
        type="button"
        className="tag-x"
        aria-label={`Remover tag ${interest.tag} de ${trackLabel}`}
        onClick={() => onRemove(interest.id)}
      >
        {ICONS.x}
      </button>
    </span>
  );
});

const TastePickRow = memo(function TastePickRow({
  pick,
  showRemove,
  onRemove,
}: {
  pick: State["tastePicks"][number];
  showRemove: boolean;
  onRemove: (pick: State["tastePicks"][number]) => void;
}) {
  return (
    <div className="row">
      <span>{pick.title}</span>
      <span className="value">
        {pick.kind}
        {pick.source === "adicionado" ? " · acompanhando" : ""}
        {showRemove && (
          <button
            type="button"
            className="remove-pick"
            aria-label={`Tirar ${pick.title} do perfil de gosto`}
            onClick={() => onRemove(pick)}
          >
            tirar
          </button>
        )}
      </span>
    </div>
  );
});

// Fileira de cartões que arrasta pro lado (mouse, toque e trackpad),
// com o próximo cartão espiando na borda e setas quando há mais.
function CardRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ x: number; left: number; moved: boolean } | null>(null);
  const suppressClick = useRef(0);
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);
  const arrowsRef = useRef({ left: false, right: false });

  function updateArrows() {
    const row = rowRef.current;
    if (!row) return;
    const left = row.scrollLeft > 8;
    const right = row.scrollLeft < row.scrollWidth - row.clientWidth - 8;
    if (left !== arrowsRef.current.left) {
      arrowsRef.current.left = left;
      setCanLeft(left);
    }
    if (right !== arrowsRef.current.right) {
      arrowsRef.current.right = right;
      setCanRight(right);
    }
  }
  const childCount = Array.isArray(children) ? children.length : 1;
  useEffect(() => {
    updateArrows();
    window.addEventListener("resize", updateArrows);
    return () => window.removeEventListener("resize", updateArrows);
    // só quando a quantidade de cartões muda — ler scrollWidth a
    // cada render forçava layout no meio da digitação/animação
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [childCount]);

  function scrollByCard(direction: 1 | -1) {
    const row = rowRef.current;
    if (!row) return;
    row.scrollBy({ left: direction * 480, behavior: "smooth" });
  }

  return (
    <div className="card-row-wrap">
      <div
        ref={rowRef}
        className="cards"
        role="region"
        aria-label={label}
        onScroll={updateArrows}
        onPointerDown={(e) => {
          if (e.pointerType !== "mouse") return;
          const row = rowRef.current;
          if (!row) return;
          drag.current = { x: e.clientX, left: row.scrollLeft, moved: false };
        }}
        onPointerMove={(e) => {
          const row = rowRef.current;
          const start = drag.current;
          if (!row || !start || e.pointerType !== "mouse") return;
          const dx = e.clientX - start.x;
          if (Math.abs(dx) > 6) {
            start.moved = true;
            row.classList.add("dragging");
          }
          if (start.moved) row.scrollLeft = start.left - dx;
        }}
        onPointerUp={() => {
          if (drag.current?.moved) suppressClick.current = Date.now();
          drag.current = null;
          rowRef.current?.classList.remove("dragging");
        }}
        onPointerLeave={() => {
          drag.current = null;
          rowRef.current?.classList.remove("dragging");
        }}
        onClickCapture={(e) => {
          if (Date.now() - suppressClick.current < 250) {
            e.preventDefault();
            e.stopPropagation();
          }
        }}
      >
        {children}
      </div>
      {canLeft && (
        <button
          type="button"
          className="row-arrow left"
          aria-label={`Ver cartões anteriores: ${label}`}
          onClick={() => scrollByCard(-1)}
        >
          {ICONS.chevL}
        </button>
      )}
      {canRight && (
        <button
          type="button"
          className="row-arrow right"
          aria-label={`Ver mais cartões: ${label}`}
          onClick={() => scrollByCard(1)}
        >
          {ICONS.chevR}
        </button>
      )}
    </div>
  );
}

const AddCard = memo(function AddCard({
  title,
  text,
  onClick,
}: {
  title: string;
  text: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="card add-card"
      onClick={() => onClick()}
      aria-label={title}
    >
      <span className="add-plus">{ICONS.plus}</span>
      <span className="add-title">{title}</span>
      <span className="add-text">{text}</span>
    </button>
  );
});

// Gostei / não gostei: coração e coração partido. Tocar de novo desfaz,
// tocar no outro troca. A reação fica salva e alimenta a base de gosto.
const ReactionButtons = memo(function ReactionButtons({
  title,
  reaction,
  onReact,
}: {
  title: string;
  reaction: string | null;
  onReact: (reaction: "like" | "dislike" | null) => void;
}) {
  return (
    <span className="reactions">
      <button
        type="button"
        className={`round-btn reaction like${reaction === "like" ? " on" : ""}`}
        aria-pressed={reaction === "like"}
        aria-label={
          reaction === "like"
            ? `Desfazer gostei de ${title}`
            : `Gostei de ${title} — traz mais disso`
        }
        onClick={(e) => {
          e.stopPropagation();
          onReact(reaction === "like" ? null : "like");
        }}
      >
        {ICONS.heart}
      </button>
      <button
        type="button"
        className={`round-btn reaction dislike${reaction === "dislike" ? " on" : ""}`}
        aria-pressed={reaction === "dislike"}
        aria-label={
          reaction === "dislike"
            ? `Desfazer não gostei de ${title}`
            : `Não gostei de ${title} — traz menos disso`
        }
        onClick={(e) => {
          e.stopPropagation();
          onReact(reaction === "dislike" ? null : "dislike");
        }}
      >
        {ICONS.heartBroken}
      </button>
    </span>
  );
});

// Linha do Acompanhando (layout da primeira prévia): miniatura,
// título, nota curta, selo da trilha e pílula de estado. Tocar na
// pílula abre o menu de estado (seleção direta, sem avançar de um
// em um); tocar na capa/título abre a edição completa.
const BacklogRow = memo(function BacklogRow({
  item,
  highlighted,
  menuOpen,
  onEdit,
  onStateMenu,
}: {
  item: BacklogItem;
  highlighted: boolean;
  menuOpen: boolean;
  onEdit: (item: BacklogItem) => void;
  onStateMenu: (item: BacklogItem, anchor: HTMLElement) => void;
}) {
  const src = coverSrc(item);
  const labels = STATE_PILL_LABELS[item.kind] ?? STATE_PILL_LABELS.jogo;
  const fallbackNote =
    item.state === 0
      ? "na fila pra depois"
      : item.state === 1
        ? "em andamento agora"
        : item.state === 3
          ? "quero descobrir mais"
          : "já concluído";
  return (
    <div
      className={`qrow acomp-row${item.state === 2 ? " finished" : ""}${highlighted ? " highlight" : ""}`}
      data-backlog-row={item.id}
      role="button"
      tabIndex={0}
      aria-label={`Editar ${item.title} — título, trilha, estado e nota`}
      onClick={() => onEdit(item)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onEdit(item);
        }
      }}
    >
      {src ? (
        <img src={src} alt="" />
      ) : (
        <span className="thumb-empty">{item.title.slice(0, 1)}</span>
      )}
      <span className="info">
        <span className="t" style={{ display: "block" }}>{item.title}</span>
        <span className="s" style={{ display: "block" }}>{item.sub || fallbackNote}</span>
      </span>
      <span className="kind">{item.kind.toUpperCase()}</span>
      <button
        type="button"
        className={`state-btn s${item.state}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={`Estado de ${item.title}: ${labels?.[item.state]}. Tocar pra escolher outro estado`}
        onClick={(e) => {
          e.stopPropagation();
          onStateMenu(item, e.currentTarget);
        }}
      >
        <i aria-hidden="true" />
        {labels?.[item.state]}
      </button>
    </div>
  );
});

// Fundo de onda de seda: fitas diagonais fluindo devagar em canvas,
// transplantadas da prévia aprovada (previa-fundo-hub) com o embaçado
// do Hub — na prévia era nítida demais. Intensidade igual à que o Hub
// já tinha; a crista fina da prévia vira só um brilho largo e suave, e
// o blur no CSS (.wave) fecha a vibe embaçada. Trocar de tema interpola
// as cores do canvas, sem corte.
const WaveBackground = memo(function WaveBackground({
  themeIdx,
}: {
  themeIdx: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const colorsRef = useRef<{ cur: Record<string, Rgb>; target: Record<string, Rgb> } | null>(null);
  const drawRef = useRef<((t: number) => void) | null>(null);

  // tema novo vira alvo da interpolação (ou redesenha parado, sem movimento)
  useEffect(() => {
    const theme = THEMES[themeIdx] ?? THEMES[0];
    if (!theme) return;
    const clone = (t: WaveTheme): Record<string, Rgb> => ({
      deep: [...t.deep] as Rgb,
      deep2: [...t.deep2] as Rgb,
      c1: [...t.c1] as Rgb,
      c2: [...t.c2] as Rgb,
      c3: [...t.c3] as Rgb,
    });
    if (!colorsRef.current) colorsRef.current = { cur: clone(theme), target: clone(theme) };
    else colorsRef.current.target = clone(theme);
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      colorsRef.current.cur = clone(theme);
      drawRef.current?.(performance.now());
    }
  }, [themeIdx]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    if (!colorsRef.current) {
      const theme = THEMES[0];
      if (!theme) return;
      const clone = (t: WaveTheme): Record<string, Rgb> => ({
        deep: [...t.deep] as Rgb,
        deep2: [...t.deep2] as Rgb,
        c1: [...t.c1] as Rgb,
        c2: [...t.c2] as Rgb,
        c3: [...t.c3] as Rgb,
      });
      colorsRef.current = { cur: clone(theme), target: clone(theme) };
    }
    const colors = colorsRef.current;
    const motionOn = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // intensidade igual à que o Hub já tinha (a média da prévia)
    const intensity = 1.05;
    let W = 0;
    let H = 0;
    let raf = 0;

    const rgba = (c: Rgb, a: number) =>
      `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;

    function draw(t: number) {
      if (!W || !ctx) return;
      const cur = colors.cur;
      const target = colors.target;
      for (const k of ["deep", "deep2", "c1", "c2", "c3"]) {
        const c = cur[k];
        const tg = target[k];
        if (!c || !tg) continue;
        for (let i = 0; i < 3; i++) {
          const ci = c[i] ?? 0;
          const ti = tg[i] ?? 0;
          c[i] = ci + (ti - ci) * 0.045;
        }
      }
      const deep = cur.deep ?? [4, 22, 20];
      const deep2 = cur.deep2 ?? [2, 10, 12];
      const c1 = cur.c1 ?? [45, 212, 191];
      const c2 = cur.c2 ?? [14, 165, 164];
      const c3 = cur.c3 ?? [153, 246, 228];

      const base = ctx.createLinearGradient(0, 0, W * 0.7, H);
      base.addColorStop(0, rgba(deep, 1));
      base.addColorStop(1, rgba(deep2, 1));
      ctx.fillStyle = base;
      ctx.fillRect(0, 0, W, H);

      ctx.globalCompositeOperation = "lighter";
      const glowBlob = (x: number, y: number, r: number, color: Rgb, alpha: number) => {
        const g = ctx.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, rgba(color, alpha));
        g.addColorStop(1, rgba(color, 0));
        ctx.fillStyle = g;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
      };
      glowBlob(W * 0.82, H * 0.12, Math.max(W, H) * 0.55, c2, 0.16 * intensity);
      glowBlob(W * 0.08, H * 0.95, Math.max(W, H) * 0.5, c1, 0.1 * intensity);

      const bands = 6;
      for (let i = 0; i < bands; i++) {
        const p = i / (bands - 1);
        const baseY = H * (0.02 + p * 1.04);
        const amp = (38 + p * 78) * (0.7 + intensity * 0.45);
        const thick = H * (0.2 + p * 0.16);
        const speed = 0.0001 + p * 0.00006;
        const phase = i * 1.35;
        const alpha = (0.1 + Math.sin(p * Math.PI) * 0.17) * intensity;
        const color = i % 2 === 0 ? c1 : c2;
        const edgeY = (x: number, off: number) => {
          const diag = (x / W - 0.5) * H * 0.3;
          return (
            baseY -
            diag +
            off +
            Math.sin(x * 0.0016 + t * speed + phase) * amp +
            Math.sin(x * 0.0007 - t * speed * 0.7 + phase * 2) * amp * 0.7
          );
        };
        const grad = ctx.createLinearGradient(0, baseY - thick, 0, baseY + thick);
        grad.addColorStop(0, rgba(color, 0));
        grad.addColorStop(0.45, rgba(color, alpha));
        grad.addColorStop(1, rgba(color, 0));
        ctx.beginPath();
        for (let x = -40; x <= W + 40; x += 14) {
          const y = edgeY(x, 0);
          if (x === -40) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        for (let x = W + 40; x >= -40; x -= 14) ctx.lineTo(x, edgeY(x, thick));
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();

        // crista só como brilho largo e suave — nada de linha nítida
        ctx.beginPath();
        for (let x = -40; x <= W + 40; x += 14) {
          const cy = edgeY(x, 0);
          if (x === -40) ctx.moveTo(x, cy);
          else ctx.lineTo(x, cy);
        }
        ctx.strokeStyle = rgba(c3, alpha * 0.22);
        ctx.lineWidth = 36;
        ctx.stroke();
      }
      ctx.globalCompositeOperation = "source-over";
    }
    drawRef.current = draw;

    function resize() {
      if (!canvas || !ctx) return;
      // O canvas vive atrás de um blur de 16px: renderizar em
      // resolução cheia (dpr até 1.6) + blur de tela inteira a cada
      // frame saturava a GPU do iPad e digitar/rolar painel
      // engasgava. Em ~1/3 da resolução o visual é o mesmo — o
      // embaçado esconde a diferença — por uma fração do custo.
      const scale = 0.34;
      W = window.innerWidth;
      H = window.innerHeight;
      canvas.width = Math.max(2, Math.round(W * scale));
      canvas.height = Math.max(2, Math.round(H * scale));
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      if (!motionOn) draw(performance.now());
    }
    let lastDraw = 0;
    function loop(t: number) {
      // seda fluindo devagar não precisa de 60fps; 30 libera a
      // GPU pro teclado, pra rolagem e pros toques. Com campo
      // focado, pausa de vez: o fundo é atmosfera atrás do painel,
      // ninguém repara ele parado enquanto digita — e cada frame
      // dele é blur de tela inteira disputando com o teclado.
      const ae = document.activeElement;
      const typing =
        ae instanceof HTMLElement &&
        (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA");
      if (t - lastDraw >= 33 && !typing) {
        lastDraw = t;
        draw(t);
      }
      raf = requestAnimationFrame(loop);
    }
    function onVisibility() {
      cancelAnimationFrame(raf);
      if (!document.hidden && motionOn) raf = requestAnimationFrame(loop);
    }
    resize();
    window.addEventListener("resize", resize);
    document.addEventListener("visibilitychange", onVisibility);
    if (motionOn) raf = requestAnimationFrame(loop);
    else draw(performance.now());
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", onVisibility);
      drawRef.current = null;
    };
  }, []);

  return <canvas ref={canvasRef} className="wave" aria-hidden="true" />;
});
