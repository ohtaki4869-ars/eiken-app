import { NextResponse } from 'next/server';
import { fetchNewsArticle } from '@/lib/rss';
import { generateQuestions, getTodayFormat, GeneratedQuestions, GenerationTimings, ReadingBalanceRecord } from '@/lib/claude';
import { normalizeBlankMarkers } from '@/lib/readingChoiceChecks';

export const maxDuration = 300;

// v5.6: maxDuration到達によるVercelのプラットフォームタイムアウトは非JSON応答を返すため、
// クライアント側のres.json()がSyntaxErrorで失敗する（"問題の取得に失敗しました"の原因）。
// maxDurationより前にソフトタイムアウトさせ、必ずこのルート自身がJSONで応答できるようにする。
const SOFT_TIMEOUT_MS = 270_000;

class GenerationTimeoutError extends Error {}

// v5.16: 生成に失敗した日は、/api/generateへのアクセスのたびに再生成を試みてまた失敗し、
// そのたびにAPI課金が発生していた（2026-09-27は読解のタイムアウトで2回連続、各270秒）。
// 失敗後しばらくは再生成を試みず過去分フォールバックを即返すため、短いTTLの失敗マーカーを置く。
// FAILURE_MARKER_TTL_SEC はローカルでTTL経過後の挙動を確認するための上書き用（本番では未設定）。
const FAILURE_MARKER_TTL_SEC = Number(process.env.FAILURE_MARKER_TTL_SEC) > 0
  ? Math.floor(Number(process.env.FAILURE_MARKER_TTL_SEC))
  : 15 * 60;
// Vercelのランタイムログは保持期間が短く（1時間未満の実績あり）、翌日には失敗原因を追えないため、
// 失敗イベントをKVにも残す。日付ごとに最大20件、7日で自然に消える。
const FAILURE_LOG_TTL_SEC = 60 * 60 * 24 * 7;
const FAILURE_LOG_MAX_ENTRIES = 20;

// v5.18: 生成中の目印（generating:{日付}）。同じ日の生成が2本並行して走らないようにする。
// maxDuration（300秒）で関数が打ち切られて目印を消せなかった場合も、この有効期限で自然に消える。
const GENERATION_LOCK_TTL_SEC = 300;

// v5.18: 生成のきっかけ。cron は ?cron=true（当日分が保存済みなら何もしない）、
// 再生成ボタンは ?refresh=true（必ず作り直す）、画面を開いたときはクエリなし
type GenerationTrigger = 'cron' | 'refresh' | 'access';

interface FailureLogEntry {
  at: string;
  kind: 'timeout' | 'error';
  error: string;
  forceRefresh: boolean;
  trigger: GenerationTrigger;
  // 失敗した時点でまだ終わっていなかったステップ（タイムアウト時にどちらが原因かを判別するため）
  stage: string;
  generationElapsedMs: number;
  vocabInitialMs: number | null;
  readingInitialMs: number | null;
}

// v5.17: 成功・失敗を問わず、生成1回ごとに読解の出力量・所要時間を記録する（Vercelのログ保持が短く、
// 上限ぎりぎりかどうかを後から日ごとに追えなかったため）。キーは generation_log:{日付}（配列）
const GENERATION_LOG_TTL_SEC = 60 * 60 * 24 * 30;
const GENERATION_LOG_MAX_ENTRIES = 20;

interface GenerationLogEntry {
  at: string;
  date: string;
  format: string;
  // v5.18: skipped = 生成しなかった（cronで当日分が保存済み、または別の生成が実行中）。理由はnoteに入る
  result: 'success' | 'timeout' | 'error' | 'skipped';
  forceRefresh: boolean;
  trigger: GenerationTrigger;
  note?: string;
  // v5.19: 失敗・タイムアウトのときだけ入る。remainingHardErrorsは最後に確認した時点のハードエラーで、
  // 先頭に「構造: 」「質: 」を付ける（チェックまで進まなかった場合は空）
  errorMessage?: string;
  stage?: string;
  remainingHardErrors?: string[];
  generationElapsedMs: number;
  readingInitialMs: number | null;
  // 読解の最初の呼び出し（初回生成）の値。呼び出しが終わらなかった場合はnull
  readingOutputTokens: number | null;
  readingStopReason: string | null;
  readingRepairedQuestionCount: number;
  // 修正にかけた設問ごとの、きっかけになったエラー
  readingRepairs: { question: number; reasons: string[]; changedChoices?: string[]; attempts: number; resolved: boolean; unresolved?: string[] }[];
  readingRetryCount: number;
  // 内容一致のみ: 控えめな表現が正解・誤答に出てくる回数（1セット合計）と警告の有無。空所補充・未完了はnull
  readingHedges: { correct: number; wrong: number; warn: boolean } | null;
  // 選択肢の偏りの機械チェック（[ReadingCheck]）の全項目と、warn=trueの項目一覧（"q=N check"）。
  // 生成がチェックまで進まなかった場合（失敗・タイムアウト）はnull
  readingChecks: { q: number | 'set'; check: string; value: string | number; warn: boolean }[] | null;
  readingCheckWarnings: string[] | null;
  // 読解の既存の警告（正解が単独最長・選択肢の語数・本文語数など）
  readingLegacyWarnings: string[];
  // v5.19: 修正・作り直しの後も残ったが、質の問題なので配信したハードエラー
  readingQualityWarnings: string[];
  // v5.19: 読解本文の語数。初回生成の時点と、修正・作り直しが終わった時点（そこまで進まなかった場合はnull）
  readingPassageWordCountInitial: number | null;
  readingPassageWordCountFinal: number | null;
  // v5.20: 空所補充でモデルが選んだdiscourse型の種類と、直近で使ったため選ばせなかった種類。内容一致の日はnull
  discourseType: string | null;
  discourseTypesExcluded: string[] | null;
  // v5.20: 内容一致の極端化・控えめな表現の配分の修正（対象の設問、前後の回数、行わなかった理由）。修正の理由はreadingRepairsのreasonsに入る
  readingBalance: ReadingBalanceRecord | null;
  // 初回・本文全体の再生成それぞれの呼び出し
  readingCalls: { kind: 'initial' | 'retry'; outputTokens: number | null; stopReason: string | null; ms: number }[];
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      const timer = setTimeout(() => reject(new GenerationTimeoutError(`Generation exceeded soft timeout of ${ms}ms`)), ms);
      timer.unref?.();
    }),
  ]);
}

export function getJSTDateKey(date?: Date): string {
  const now = date || new Date();
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return jst.toISOString().split('T')[0];
}

async function getKV() {
  if (process.env.KV_REST_API_URL) {
    const { kv } = await import('@vercel/kv');
    return kv;
  }
  return null;
}

// force refresh 連打で毎回同じ単語抽選にならないよう、日付ごとの再生成回数を数えて
// generateQuestions の attempt（WordBankシードのオフセット）に渡す
async function getAndIncrementRefreshAttempt(dateKey: string): Promise<number> {
  try {
    const kv = await getKV();
    if (kv) {
      const count = await kv.incr(`refresh_attempt:${dateKey}`);
      await kv.expire(`refresh_attempt:${dateKey}`, 60 * 60 * 24);
      return count;
    }
    const fs = await import('fs');
    const path = await import('path');
    const dir = path.join(process.cwd(), '.cache');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const counterFile = path.join(dir, `refresh-attempt-${dateKey}.json`);
    const current = fs.existsSync(counterFile) ? JSON.parse(fs.readFileSync(counterFile, 'utf-8')).count : 0;
    const next = current + 1;
    fs.writeFileSync(counterFile, JSON.stringify({ count: next }));
    return next;
  } catch {
    return 0;
  }
}

// 生成済み日付一覧（新しい順、最大30件）を返す。KVでは question_dates キー、
// ローカルファイルキャッシュでは .cache配下のファイル名一覧から求める。
// getRecentlyUsedWords（出題済み語の除外集合作り）と generate失敗時の過去分フォールバックの両方で使う。
async function getRecentDateKeys(limit = 30): Promise<string[]> {
  const kv = await getKV();
  if (kv) {
    const allDates = (await kv.get<string[]>('question_dates')) || [];
    return [...allDates].sort().reverse().slice(0, limit);
  }
  const fs = await import('fs');
  const path = await import('path');
  const dir = path.join(process.cwd(), '.cache');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f: string) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .map((f: string) => f.replace('.json', ''))
    .sort()
    .reverse()
    .slice(0, limit);
}

// v5.2 A-1: 直近30日分の出題済み語（正解語・誤答語とも）を集めてsampleWordBankへの除外集合にする。
async function getRecentlyUsedWords(): Promise<Set<string>> {
  const words = new Set<string>();
  try {
    const dates = await getRecentDateKeys(30);
    for (const date of dates) {
      const data = await loadQuestions(date);
      data?.vocabQuestions?.forEach(q => {
        Object.values(q.choices).forEach(word => words.add(word.toLowerCase().trim()));
      });
    }
  } catch (e) {
    console.warn('[getRecentlyUsedWords] failed, continuing with seed list only:', e);
  }
  return words;
}

// v5.14: 当日分の生成が失敗し、当日分のキャッシュも存在しない場合に、直近の生成済み過去分の
// うち最新のものを代わりに返す（エラー画面を出さず、学習を継続できるようにするため）。
async function findFallbackQuestions(
  excludeDateKey: string
): Promise<{ date: string; data: GeneratedQuestions } | null> {
  try {
    const dates = await getRecentDateKeys(30);
    for (const date of dates) {
      if (date === excludeDateKey) continue;
      const data = await loadQuestions(date);
      if (data) return { date, data };
    }
  } catch (e) {
    console.warn('[findFallbackQuestions] failed:', e);
  }
  return null;
}

// v5.20: 空所の表記を「( N )」にそろえて返す（保存済みの過去分に「(1)」の表記が残っているため）
function normalizeSavedQuestions(data: GeneratedQuestions | null): GeneratedQuestions | null {
  if (data?.readingFormat !== 'fill-in-blank') return data;
  return { ...data, readingPassage: normalizeBlankMarkers(data.readingPassage) };
}

export async function loadQuestions(dateKey: string): Promise<GeneratedQuestions | null> {
  try {
    const kv = await getKV();
    if (kv) {
      return normalizeSavedQuestions(await kv.get<GeneratedQuestions>(`questions:${dateKey}`));
    }
    const fs = await import('fs');
    const path = await import('path');
    const cacheFile = path.join(process.cwd(), '.cache', `${dateKey}.json`);
    if (!fs.existsSync(cacheFile)) return null;
    return normalizeSavedQuestions(JSON.parse(fs.readFileSync(cacheFile, 'utf-8')));
  } catch {
    return null;
  }
}

async function saveQuestions(dateKey: string, data: GeneratedQuestions) {
  try {
    const kv = await getKV();
    if (kv) {
      await kv.set(`questions:${dateKey}`, data, { ex: 60 * 60 * 24 * 30 });
      const dates: string[] = (await kv.get<string[]>('question_dates')) || [];
      if (!dates.includes(dateKey)) {
        const updated = [dateKey, ...dates].slice(0, 30);
        await kv.set('question_dates', updated, { ex: 60 * 60 * 24 * 30 });
      }
      // 翌日の復習用に単語カードを保存
      const nextDay = new Date(dateKey + 'T00:00:00+09:00');
      nextDay.setDate(nextDay.getDate() + 1);
      const nextKey = nextDay.toISOString().split('T')[0];
      await kv.set(`flashcards:${nextKey}`, data.vocabQuestions, { ex: 60 * 60 * 24 * 30 });
    } else {
      const fs = await import('fs');
      const path = await import('path');
      const dir = path.join(process.cwd(), '.cache');
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${dateKey}.json`), JSON.stringify(data));
      // ローカル：翌日分フラッシュカード保存
      const nextDay = new Date(dateKey + 'T00:00:00+09:00');
      nextDay.setDate(nextDay.getDate() + 1);
      const nextKey = nextDay.toISOString().split('T')[0];
      fs.writeFileSync(path.join(dir, `flashcards-${nextKey}.json`), JSON.stringify(data.vocabQuestions));
    }
  } catch (e) {
    console.error('Cache save failed:', e);
  }
}

// v5.16: 失敗マーカーの有無。ローカルファイルキャッシュではKVのTTLが使えないため期限時刻を持たせる。
async function hasFailureMarker(dateKey: string): Promise<boolean> {
  try {
    const kv = await getKV();
    if (kv) return (await kv.get(`failed_attempt:${dateKey}`)) !== null;
    const fs = await import('fs');
    const path = await import('path');
    const markerFile = path.join(process.cwd(), '.cache', `failed-attempt-${dateKey}.json`);
    if (!fs.existsSync(markerFile)) return false;
    return JSON.parse(fs.readFileSync(markerFile, 'utf-8')).expiresAt > Date.now();
  } catch {
    // マーカーが読めない場合は抑制しない（従来通り生成を試みる）
    return false;
  }
}

async function setFailureMarker(dateKey: string) {
  try {
    const kv = await getKV();
    if (kv) {
      await kv.set(`failed_attempt:${dateKey}`, new Date().toISOString(), { ex: FAILURE_MARKER_TTL_SEC });
      return;
    }
    const fs = await import('fs');
    const path = await import('path');
    const dir = path.join(process.cwd(), '.cache');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `failed-attempt-${dateKey}.json`),
      JSON.stringify({ expiresAt: Date.now() + FAILURE_MARKER_TTL_SEC * 1000 })
    );
  } catch (e) {
    console.warn('[setFailureMarker] failed:', e);
  }
}

// v5.18: 生成中の目印を置く（SET NX）。取れた場合は目印の中身（消すときの照合用）を、
// 別の生成が実行中で取れなかった場合はnullを返す。KVが使えない・読めない場合は抑制しない（従来通り生成する）
async function acquireGenerationLock(dateKey: string): Promise<string | null> {
  const token = `${new Date().toISOString()}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    const kv = await getKV();
    if (kv) {
      const ok = await kv.set(`generating:${dateKey}`, token, { nx: true, ex: GENERATION_LOCK_TTL_SEC });
      return ok === null ? null : token;
    }
    const fs = await import('fs');
    const path = await import('path');
    const dir = path.join(process.cwd(), '.cache');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const lockFile = path.join(dir, `generating-${dateKey}.json`);
    const body = JSON.stringify({ token, expiresAt: Date.now() + GENERATION_LOCK_TTL_SEC * 1000 });
    try {
      fs.writeFileSync(lockFile, body, { flag: 'wx' });
      return token;
    } catch {
      // 既にある: 期限切れなら置き換える
      if (JSON.parse(fs.readFileSync(lockFile, 'utf-8')).expiresAt > Date.now()) return null;
      fs.writeFileSync(lockFile, body);
      return token;
    }
  } catch (e) {
    console.warn('[acquireGenerationLock] failed (continuing without lock):', e);
    return token;
  }
}

// 自分が置いた目印だけを消す（有効期限切れの後に別の生成が置いた目印を消さないため）
async function releaseGenerationLock(dateKey: string, token: string) {
  try {
    const kv = await getKV();
    if (kv) {
      if ((await kv.get<string>(`generating:${dateKey}`)) === token) await kv.del(`generating:${dateKey}`);
      return;
    }
    const fs = await import('fs');
    const path = await import('path');
    const lockFile = path.join(process.cwd(), '.cache', `generating-${dateKey}.json`);
    if (fs.existsSync(lockFile) && JSON.parse(fs.readFileSync(lockFile, 'utf-8')).token === token) fs.unlinkSync(lockFile);
  } catch (e) {
    console.warn('[releaseGenerationLock] failed:', e);
  }
}

// v5.18: 保存済みの分が「その日の生成に成功したもの」か。questions:{日付} には成功時しか書き込まないが、
// 過去分フォールバックの印（isFallback）や別の日の生成日時を持つものは当日分とみなさない
function isGeneratedFor(data: GeneratedQuestions, dateKey: string): boolean {
  if (data.isFallback) return false;
  if (!data.generatedAt) return false;
  return getJSTDateKey(new Date(data.generatedAt)) === dateKey;
}

// 書き込みに失敗しても生成結果の返却は止めない（警告ログのみ）
async function appendGenerationLog(dateKey: string, entry: GenerationLogEntry) {
  try {
    const kv = await getKV();
    if (kv) {
      const entries = (await kv.get<GenerationLogEntry[]>(`generation_log:${dateKey}`)) || [];
      const updated = [...entries, entry].slice(-GENERATION_LOG_MAX_ENTRIES);
      await kv.set(`generation_log:${dateKey}`, updated, { ex: GENERATION_LOG_TTL_SEC });
      return;
    }
    const fs = await import('fs');
    const path = await import('path');
    const dir = path.join(process.cwd(), '.cache');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const logFile = path.join(dir, `generation-log-${dateKey}.json`);
    const entries: GenerationLogEntry[] = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf-8')) : [];
    fs.writeFileSync(logFile, JSON.stringify([...entries, entry].slice(-GENERATION_LOG_MAX_ENTRIES)));
  } catch (e) {
    console.warn('[appendGenerationLog] failed:', e);
  }
}

async function readGenerationLog(dateKey: string): Promise<GenerationLogEntry[]> {
  const kv = await getKV();
  if (kv) return (await kv.get<GenerationLogEntry[]>(`generation_log:${dateKey}`)) || [];
  const fs = await import('fs');
  const path = await import('path');
  const logFile = path.join(process.cwd(), '.cache', `generation-log-${dateKey}.json`);
  return fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf-8')) : [];
}

// v5.20: 直近2回の空所補充で使ったdiscourse型の種類（新しい順）。同じ日の再生成で除外の対象が変わらないよう、当日の記録は読まない。
// 読めない場合は除外なしで生成する
async function getRecentDiscourseTypes(todayKey: string): Promise<string[]> {
  const found: string[] = [];
  try {
    const dates = (await getRecentDateKeys(14)).filter(date => date < todayKey);
    for (const date of dates) {
      const entries = await readGenerationLog(date);
      const latest = [...entries].reverse().find(e => e.result === 'success' && e.discourseType);
      if (latest?.discourseType) found.push(latest.discourseType);
      if (found.length === 2) break;
    }
  } catch (e) {
    console.warn('[getRecentDiscourseTypes] failed, continuing without exclusions:', e);
  }
  return found;
}

function buildGenerationLogEntry(
  dateKey: string, format: string, result: GenerationLogEntry['result'], forceRefresh: boolean,
  trigger: GenerationTrigger, generationElapsedMs: number, timings: GenerationTimings, note?: string,
  failure?: { errorMessage: string; stage: string }
): GenerationLogEntry {
  const calls = timings.reading?.calls ?? [];
  const initial = calls.find(c => c.kind === 'initial');
  const hardErrors = timings.reading?.hardErrors;
  return {
    at: new Date().toISOString(),
    date: dateKey,
    format,
    result,
    forceRefresh,
    trigger,
    ...(note ? { note } : {}),
    ...(failure ? {
      ...failure,
      remainingHardErrors: [
        ...(hardErrors?.structure ?? []).map(e => `構造: ${e}`),
        ...(hardErrors?.quality ?? []).map(e => `質: ${e}`),
      ],
    } : {}),
    generationElapsedMs,
    readingInitialMs: timings.readingInitialMs ?? null,
    readingOutputTokens: initial?.outputTokens ?? null,
    readingStopReason: initial?.stopReason ?? null,
    readingRepairedQuestionCount: timings.reading?.repairedQuestionCount ?? 0,
    readingRepairs: timings.reading?.repairs ?? [],
    readingRetryCount: timings.reading?.retryCount ?? 0,
    readingHedges: timings.reading?.hedges ?? null,
    readingChecks: timings.reading?.checks ?? null,
    readingCheckWarnings: timings.reading?.checkWarnings ?? null,
    readingLegacyWarnings: timings.reading?.legacyWarnings ?? [],
    readingQualityWarnings: timings.reading?.qualityWarnings ?? [],
    readingPassageWordCountInitial: timings.reading?.passageWordCountInitial ?? null,
    readingPassageWordCountFinal: timings.reading?.passageWordCountFinal ?? null,
    discourseType: timings.reading?.discourseType ?? null,
    discourseTypesExcluded: timings.reading?.discourseTypesExcluded ?? null,
    readingBalance: timings.reading?.balance ?? null,
    readingCalls: calls,
  };
}

async function appendFailureLog(dateKey: string, entry: FailureLogEntry) {
  try {
    const kv = await getKV();
    if (kv) {
      const entries = (await kv.get<FailureLogEntry[]>(`failure_log:${dateKey}`)) || [];
      const updated = [...entries, entry].slice(-FAILURE_LOG_MAX_ENTRIES);
      await kv.set(`failure_log:${dateKey}`, updated, { ex: FAILURE_LOG_TTL_SEC });
      return;
    }
    const fs = await import('fs');
    const path = await import('path');
    const dir = path.join(process.cwd(), '.cache');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const logFile = path.join(dir, `failure-log-${dateKey}.json`);
    const entries: FailureLogEntry[] = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf-8')) : [];
    fs.writeFileSync(logFile, JSON.stringify([...entries, entry].slice(-FAILURE_LOG_MAX_ENTRIES)));
  } catch (e) {
    console.warn('[appendFailureLog] failed:', e);
  }
}

function fallbackResponse(fallback: { date: string; data: GeneratedQuestions }) {
  return NextResponse.json({
    ...fallback.data,
    isFallback: true,
    fallbackDate: fallback.date,
  });
}

// v5.18: 生成しなかった場合の応答。当日分があればそれを、なければ過去分を返す
async function cachedOrFallbackResponse(todayKey: string, reason: string) {
  const cached = await loadQuestions(todayKey);
  if (cached) return NextResponse.json(cached);
  const fallback = await findFallbackQuestions(todayKey);
  if (fallback) {
    console.warn(`[generate] ${reason}; falling back to ${fallback.date}`);
    return fallbackResponse(fallback);
  }
  return NextResponse.json({ error: `${reason}; no past questions are available.` }, { status: 503 });
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  // v5.18: cronは ?cron=true。当日分が成功した生成として保存済みなら何もしない（夜中に画面を開いて
  // 生成された分を8時に上書きしないため）。?refresh=true（再生成ボタン）は従来どおり必ず作り直す
  const isCron = searchParams.get('cron') === 'true';
  const forceRefresh = !isCron && searchParams.get('refresh') === 'true';
  const trigger: GenerationTrigger = isCron ? 'cron' : forceRefresh ? 'refresh' : 'access';
  const todayKey = getJSTDateKey();
  const format = getTodayFormat();

  // cronで当日分が保存済みの場合。何もしなかったことをgeneration_logに残す
  const skipCronIfGenerated = async () => {
    const cached = await loadQuestions(todayKey);
    if (!cached || !isGeneratedFor(cached, todayKey)) return null;
    console.log(`[generate] cron: ${todayKey} is already generated (${cached.generatedAt}); skipping`);
    await appendGenerationLog(todayKey, buildGenerationLogEntry(
      todayKey, format, 'skipped', false, trigger, 0, {}, `cron: 当日分が保存済み（generatedAt=${cached.generatedAt}）のため何もしなかった`
    ));
    return NextResponse.json(cached);
  };

  if (isCron) {
    const skipped = await skipCronIfGenerated();
    if (skipped) return skipped;
  } else if (!forceRefresh) {
    const cached = await loadQuestions(todayKey);
    if (cached) return NextResponse.json(cached);

    // v5.16: 直近で生成に失敗していれば、再生成（数分・API課金あり）を試みず過去分を即返す。
    // cron・再生成ボタン（?refresh=true）は明示的な再試行要求なのでマーカーを無視する。
    // 特にcronは1日1回の定期生成で、0時〜8時のアクセスで失敗マーカーが立っていても抑制されてはいけない。
    if (await hasFailureMarker(todayKey)) {
      const fallback = await findFallbackQuestions(todayKey);
      if (fallback) {
        console.warn(`[generate] recent failure marker for ${todayKey}; skipping generation, falling back to ${fallback.date}`);
        return fallbackResponse(fallback);
      }
      return NextResponse.json(
        { error: 'Generation failed recently and no past questions are available; retry is suppressed for now.' },
        { status: 503 }
      );
    }
  }

  // v5.18: 同じ日の生成を2本並行して走らせない。別の生成が実行中なら、保存済みの分か過去分を返す
  const lockToken = await acquireGenerationLock(todayKey);
  if (lockToken === null) {
    console.warn(`[generate] another generation for ${todayKey} is in progress; not starting a second one (trigger=${trigger})`);
    await appendGenerationLog(todayKey, buildGenerationLogEntry(
      todayKey, format, 'skipped', forceRefresh, trigger, 0, {}, '別の生成が実行中（generating目印あり）のため生成しなかった'
    ));
    return cachedOrFallbackResponse(todayKey, 'Another generation is in progress');
  }

  try {
    // 目印を取るまでの間に別の生成が終わって保存していた場合は、作り直さない（再生成ボタンを除く）
    if (isCron) {
      const skipped = await skipCronIfGenerated();
      if (skipped) return skipped;
    } else if (!forceRefresh) {
      const cached = await loadQuestions(todayKey);
      if (cached) return NextResponse.json(cached);
    }
    return await generateAndRespond(todayKey, format, forceRefresh, isCron, trigger);
  } finally {
    await releaseGenerationLock(todayKey, lockToken);
  }
}

async function generateAndRespond(
  todayKey: string, format: ReturnType<typeof getTodayFormat>, forceRefresh: boolean, isCron: boolean, trigger: GenerationTrigger
) {
  // 作り直す時（再生成ボタン・cron）は古いアノテーションキャッシュを削除して不整合を防ぐ
  if (forceRefresh || isCron) {
    try {
      const kv = await getKV();
      if (kv) await kv.del(`annotations:${todayKey}`);
    } catch { /* ignore */ }
  }

  const timings: GenerationTimings = {};
  let generationStart: number | null = null;
  try {
    const article = await fetchNewsArticle();
    const attempt = forceRefresh || isCron ? await getAndIncrementRefreshAttempt(todayKey) : 0;
    const recentlyUsedWords = await getRecentlyUsedWords();
    const recentDiscourseTypes = format === 'fill-in-blank' ? await getRecentDiscourseTypes(todayKey) : [];
    generationStart = Date.now();
    const questions = await withTimeout(
      generateQuestions(article, format, attempt, recentlyUsedWords, timings, recentDiscourseTypes),
      SOFT_TIMEOUT_MS
    );
    await saveQuestions(todayKey, questions);
    await appendGenerationLog(todayKey, buildGenerationLogEntry(todayKey, format, 'success', forceRefresh, trigger, Date.now() - generationStart, timings));
    return NextResponse.json(questions);
  } catch (e) {
    const isTimeout = e instanceof GenerationTimeoutError;
    const generationElapsedMs = generationStart === null ? 0 : Date.now() - generationStart;
    // v5.16: どのステップが終わっていなかったかを記録する。読解・語彙は並列実行のため、
    // 未完了側の所要時間は「失敗時点の経過時間を超えていた」としか分からない。
    const stage = generationStart === null
      ? '生成開始前（記事取得・準備）'
      : [
          timings.vocabInitialMs === undefined ? `語彙初回生成が未完了(>${generationElapsedMs}ms)` : null,
          // v5.19: 応答は返ったが解析できなかった場合は「未完了」と区別する
          timings.readingInitialMs === undefined
            ? (timings.reading?.calls.some(c => c.kind === 'initial') ? '読解初回生成の応答を解析できなかった' : `読解初回生成が未完了(>${generationElapsedMs}ms)`)
            : null,
        ].filter(Boolean).join(' / ') || '初回生成後の検証・リトライ中';
    console.error('[generate] Fatal error:', String(e));
    console.error(
      `[generate] failure detail: kind=${isTimeout ? 'timeout' : 'error'} stage=${stage}` +
      ` generationElapsed=${generationElapsedMs}ms` +
      ` vocabInitial=${timings.vocabInitialMs !== undefined ? `${timings.vocabInitialMs}ms` : 'unfinished'}` +
      ` readingInitial=${timings.readingInitialMs !== undefined ? `${timings.readingInitialMs}ms` : 'unfinished'}`
    );
    await setFailureMarker(todayKey);
    await appendFailureLog(todayKey, {
      at: new Date().toISOString(),
      kind: isTimeout ? 'timeout' : 'error',
      error: String(e).slice(0, 500),
      forceRefresh,
      trigger,
      stage,
      generationElapsedMs,
      vocabInitialMs: timings.vocabInitialMs ?? null,
      readingInitialMs: timings.readingInitialMs ?? null,
    });
    await appendGenerationLog(todayKey, buildGenerationLogEntry(
      todayKey, format, isTimeout ? 'timeout' : 'error', forceRefresh, trigger, generationElapsedMs, timings, undefined,
      { errorMessage: String(e).slice(0, 500), stage }
    ));

    // 生成失敗時は当日分のキャッシュがあればそれを返す
    // （forceRefreshでの再生成失敗時、上書き前の当日分が残っているケース）
    const cached = await loadQuestions(todayKey);
    if (cached) return NextResponse.json(cached);

    // 当日分が1件もない場合、直近の過去分にフォールバックしてエラー画面を回避する
    const fallback = await findFallbackQuestions(todayKey);
    if (fallback) {
      console.warn(`[generate] falling back to past questions from ${fallback.date}`);
      return fallbackResponse(fallback);
    }

    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
