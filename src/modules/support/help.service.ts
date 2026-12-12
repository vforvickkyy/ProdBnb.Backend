import { ConflictError, NotFoundError, ValidationError } from "../../errors/AppError";
import { adminClient } from "../../lib/supabase";
import {
  ArticleInput,
  ArticleUpdate,
  CategoryInput,
  CategoryUpdate,
  HelpArticlesQuery,
} from "./support.schema";

/** Help articles (FAQs): read by anyone, edited by the support team. */

const UNIQUE_VIOLATION = "23505";

export interface HelpCategory {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  icon: string;
  audience: string;
  sort_order: number;
  article_count: number;
}

export interface HelpArticleSummary {
  id: string;
  slug: string;
  category_id: string;
  category_slug: string;
  question: string;
  /** The first sentence or so, for lists and search results. */
  snippet: string;
  audience: string;
  is_popular: boolean;
}

export interface HelpArticle extends HelpArticleSummary {
  answer: string;
  link_label: string | null;
  link_url: string | null;
  category_title: string;
  updated_at: string;
}

const ARTICLE_COLUMNS = `id, slug, category_id, question, answer, link_label, link_url, audience, is_popular, sort_order, is_published,
  updated_at, category:faq_categories!inner(slug, title, is_published)`;

interface ArticleRow {
  id: string;
  slug: string;
  category_id: string;
  question: string;
  answer: string;
  link_label: string | null;
  link_url: string | null;
  audience: string;
  is_popular: boolean;
  sort_order: number;
  is_published: boolean;
  updated_at: string;
  category: { slug: string; title: string; is_published: boolean };
}

/** "Abc. Def." -> "Abc." ; long first paragraphs are cut at a word, with an ellipsis. */
export function snippetOf(answer: string, max = 140): string {
  const first = answer.split(/\n\s*\n/)[0]!.replace(/\s+/g, " ").trim();
  if (first.length <= max) return first;
  const cut = first.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > 80 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, "")}…`;
}

function toSummary(row: ArticleRow): HelpArticleSummary {
  return {
    id: row.id,
    slug: row.slug,
    category_id: row.category_id,
    category_slug: row.category.slug,
    question: row.question,
    snippet: snippetOf(row.answer),
    audience: row.audience,
    is_popular: row.is_popular,
  };
}

function toArticle(row: ArticleRow): HelpArticle {
  return {
    ...toSummary(row),
    answer: row.answer,
    link_label: row.link_label,
    link_url: row.link_url,
    category_title: row.category.title,
    updated_at: row.updated_at,
  };
}

function audiencesFor(audience: "booker" | "host" | undefined): string[] {
  return audience ? ["all", audience] : ["all", "booker", "host"];
}

/** Words of a search, for matching: lowercase, no punctuation, no tiny words. */
export function searchTerms(search: string): string[] {
  return Array.from(
    new Set(
      search
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 3)
    )
  ).slice(0, 8);
}

/** How well an article matches: question words count three times, answer words once. */
export function searchScore(article: { question: string; answer: string }, terms: string[]): number {
  const q = article.question.toLowerCase();
  const a = article.answer.toLowerCase();
  let score = 0;
  for (const t of terms) {
    const stem = t.length > 4 ? t.slice(0, t.length - 1) : t; // "refunds" finds "refund"
    if (q.includes(stem)) score += 3;
    if (a.includes(stem)) score += 1;
  }
  return score;
}

async function publishedArticles(audience: "booker" | "host" | undefined): Promise<ArticleRow[]> {
  const { data, error } = await adminClient
    .from("faq_articles")
    .select(ARTICLE_COLUMNS)
    .eq("is_published", true)
    .eq("category.is_published", true)
    .in("audience", audiencesFor(audience))
    .order("sort_order")
    .order("question");
  if (error) throw error;
  return (data ?? []) as unknown as ArticleRow[];
}

/** The help home: categories (with how many articles each has) and the popular questions. */
export async function helpHome(audience: "booker" | "host" | undefined): Promise<{ categories: HelpCategory[]; popular: HelpArticleSummary[] }> {
  const [{ data: cats, error }, articles] = await Promise.all([
    adminClient
      .from("faq_categories")
      .select("id, slug, title, description, icon, audience, sort_order")
      .eq("is_published", true)
      .in("audience", audiencesFor(audience))
      .order("sort_order")
      .order("title"),
    publishedArticles(audience),
  ]);
  if (error) throw error;
  const counts = new Map<string, number>();
  for (const a of articles) counts.set(a.category_id, (counts.get(a.category_id) ?? 0) + 1);
  const categories = ((cats ?? []) as Omit<HelpCategory, "article_count">[])
    .map((c) => ({ ...c, article_count: counts.get(c.id) ?? 0 }))
    .filter((c) => c.article_count > 0);
  return { categories, popular: articles.filter((a) => a.is_popular).slice(0, 8).map(toSummary) };
}

export async function listHelpArticles(query: HelpArticlesQuery): Promise<HelpArticleSummary[]> {
  let rows = await publishedArticles(query.audience);
  if (query.category) rows = rows.filter((r) => r.category.slug === query.category);
  if (query.popular) rows = rows.filter((r) => r.is_popular);
  if (query.search) {
    const terms = searchTerms(query.search);
    if (terms.length === 0) return [];
    rows = rows
      .map((r) => ({ r, score: searchScore(r, terms) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 20)
      .map((x) => x.r);
  }
  return rows.map(toSummary);
}

export async function getHelpArticle(slugOrId: string): Promise<HelpArticle> {
  const column = /^[0-9a-f-]{36}$/.test(slugOrId) ? "id" : "slug";
  const { data, error } = await adminClient
    .from("faq_articles")
    .select(ARTICLE_COLUMNS)
    .eq(column, slugOrId)
    .eq("is_published", true)
    .eq("category.is_published", true)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new NotFoundError("Help article not found.");
  return toArticle(data as unknown as ArticleRow);
}

/** Published articles by id, in the given order (a topic's suggestions). */
export async function articlesByIds(ids: string[]): Promise<HelpArticleSummary[]> {
  if (ids.length === 0) return [];
  const { data, error } = await adminClient
    .from("faq_articles")
    .select(ARTICLE_COLUMNS)
    .in("id", ids)
    .eq("is_published", true)
    .eq("category.is_published", true);
  if (error) throw error;
  const byId = new Map(((data ?? []) as unknown as ArticleRow[]).map((r) => [r.id, r]));
  return ids.flatMap((id) => (byId.has(id) ? [toSummary(byId.get(id)!)] : []));
}

/** One vote per person (or anonymous device) per article; voting again changes the vote. */
export async function voteOnArticle(articleId: string, voter: string, helpful: boolean): Promise<void> {
  const { data: article } = await adminClient.from("faq_articles").select("id").eq("id", articleId).eq("is_published", true).maybeSingle();
  if (!article) throw new NotFoundError("Help article not found.");
  const { error } = await adminClient
    .from("faq_votes")
    .upsert({ article_id: articleId, voter, helpful, updated_at: new Date().toISOString() }, { onConflict: "article_id,voter" });
  if (error) throw error;
}

// -- The team's editor -----------------------------------------------------------------------------

export interface AdminCategory extends HelpCategory {
  is_published: boolean;
  created_at: string;
  updated_at: string;
}

export interface AdminArticle {
  id: string;
  category_id: string;
  slug: string;
  question: string;
  answer: string;
  link_label: string | null;
  link_url: string | null;
  audience: string;
  is_popular: boolean;
  sort_order: number;
  is_published: boolean;
  helpful_yes: number;
  helpful_no: number;
  updated_at: string;
  created_at: string;
}

function rethrowSlug(error: { code?: string } | null, what: string): void {
  if (!error) return;
  if (error.code === UNIQUE_VIOLATION) throw new ConflictError(`That address (slug) is already used by another ${what}.`);
  throw error;
}

export async function adminListCategories(): Promise<AdminCategory[]> {
  const [{ data, error }, { data: articles, error: aErr }] = await Promise.all([
    adminClient.from("faq_categories").select("*").order("sort_order").order("title"),
    adminClient.from("faq_articles").select("category_id"),
  ]);
  if (error) throw error;
  if (aErr) throw aErr;
  const counts = new Map<string, number>();
  for (const a of (articles ?? []) as { category_id: string }[]) counts.set(a.category_id, (counts.get(a.category_id) ?? 0) + 1);
  return ((data ?? []) as Omit<AdminCategory, "article_count">[]).map((c) => ({ ...c, article_count: counts.get(c.id) ?? 0 }));
}

export async function adminCreateCategory(input: CategoryInput): Promise<AdminCategory> {
  const { data, error } = await adminClient.from("faq_categories").insert(input).select("*").single();
  rethrowSlug(error, "category");
  return { ...(data as AdminCategory), article_count: 0 };
}

export async function adminUpdateCategory(id: string, input: CategoryUpdate): Promise<AdminCategory> {
  const { data, error } = await adminClient
    .from("faq_categories")
    .update({ ...input, updated_at: new Date().toISOString() })
    .eq("id", id)
    .select("*")
    .maybeSingle();
  rethrowSlug(error, "category");
  if (!data) throw new NotFoundError("Category not found.");
  return { ...(data as AdminCategory), article_count: 0 };
}

export async function adminDeleteCategory(id: string): Promise<void> {
  const { count } = await adminClient.from("faq_articles").select("id", { count: "exact", head: true }).eq("category_id", id);
  if (count) throw new ValidationError("Move or delete this category's articles first.");
  const { error } = await adminClient.from("faq_categories").delete().eq("id", id);
  if (error) throw error;
}

async function voteCounts(ids: string[]): Promise<Map<string, { yes: number; no: number }>> {
  const out = new Map<string, { yes: number; no: number }>();
  if (ids.length === 0) return out;
  const { data, error } = await adminClient.from("faq_votes").select("article_id, helpful").in("article_id", ids);
  if (error) throw error;
  for (const v of (data ?? []) as { article_id: string; helpful: boolean }[]) {
    const c = out.get(v.article_id) ?? { yes: 0, no: 0 };
    if (v.helpful) c.yes++;
    else c.no++;
    out.set(v.article_id, c);
  }
  return out;
}

const ADMIN_ARTICLE_COLUMNS =
  "id, category_id, slug, question, answer, link_label, link_url, audience, is_popular, sort_order, is_published, updated_at, created_at";

export async function adminListArticles(categoryId?: string): Promise<AdminArticle[]> {
  let q = adminClient.from("faq_articles").select(ADMIN_ARTICLE_COLUMNS).order("sort_order").order("question");
  if (categoryId) q = q.eq("category_id", categoryId);
  const { data, error } = await q;
  if (error) throw error;
  const rows = (data ?? []) as Omit<AdminArticle, "helpful_yes" | "helpful_no">[];
  const votes = await voteCounts(rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, helpful_yes: votes.get(r.id)?.yes ?? 0, helpful_no: votes.get(r.id)?.no ?? 0 }));
}

export async function adminCreateArticle(actorId: string, input: ArticleInput): Promise<AdminArticle> {
  const { data, error } = await adminClient
    .from("faq_articles")
    .insert({ ...input, updated_by: actorId })
    .select(ADMIN_ARTICLE_COLUMNS)
    .single();
  rethrowSlug(error, "article");
  return { ...(data as Omit<AdminArticle, "helpful_yes" | "helpful_no">), helpful_yes: 0, helpful_no: 0 };
}

export async function adminUpdateArticle(actorId: string, id: string, input: ArticleUpdate): Promise<AdminArticle> {
  const { data, error } = await adminClient
    .from("faq_articles")
    .update({ ...input, updated_by: actorId, updated_at: new Date().toISOString() })
    .eq("id", id)
    .select(ADMIN_ARTICLE_COLUMNS)
    .maybeSingle();
  rethrowSlug(error, "article");
  if (!data) throw new NotFoundError("Article not found.");
  const votes = await voteCounts([id]);
  return { ...(data as Omit<AdminArticle, "helpful_yes" | "helpful_no">), helpful_yes: votes.get(id)?.yes ?? 0, helpful_no: votes.get(id)?.no ?? 0 };
}

export async function adminDeleteArticle(id: string): Promise<void> {
  const { error } = await adminClient.from("faq_articles").delete().eq("id", id);
  if (error) throw error;
}
