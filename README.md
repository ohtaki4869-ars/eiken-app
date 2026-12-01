# eiken-app

英検1級レベルの語彙・読解問題を毎日自動生成する学習トレーニングアプリ。ニュース記事を題材にした読解問題と、単語帳ベースの語彙穴埋め問題を日次で生成し、解答・解説・精読ノート・リスニング問題・単語フラッシュカードまでを一貫して提供する。

- **本番環境**: https://eiken-app-eosin.vercel.app （Vercel。`main` への push で自動デプロイ）
- **技術スタック**: Next.js 16 (App Router) / React 19 / TypeScript / Tailwind CSS 4
- **LLM**: Anthropic Claude API（`@anthropic-ai/sdk`）
- **永続化**: Vercel KV（本番）/ ローカルファイルキャッシュ（開発時のフォールバック）

## 目次

- [主な機能](#主な機能)
- [アーキテクチャ](#アーキテクチャ)
- [インフラ設定](#インフラ設定)
- [環境変数](#環境変数)
- [バリデーション方針](#バリデーション方針)
- [ルールバージョン](#ルールバージョン)
- [ローカル開発](#ローカル開発)
- [デプロイ](#デプロイ)
- [ディレクトリ構成](#ディレクトリ構成)

## 主な機能

アプリ起動後のトップ画面（`/`）でリーディング／ライティングを選択する構成になっている。リスニング機能は使用実績がなかったため削除した（git履歴からは復元可能）。

### リーディング

| 機能 | パス | 概要 |
|---|---|---|
| 今日の問題 | `/reading` | 語彙穴埋め5問＋読解問題（内容一致 or 空所補充）を表示。解答・解説はデフォルト非表示で、ボタンで開閉できる。読解本文の直前には本番英検1級を再現したLLM生成の英語タイトル（v5.7）を表示する。RSS記事の元タイトル・出典表示（ページ上部、`no-print`）とは別要素。第2部見出しに**目標解答時間**（後述）を表示する |
| 問題履歴 | `/history` | 過去30日分の生成済み問題一覧 |
| 過去問再表示 | `/quiz/[date]` | 指定日の問題を表示（目標解答時間の表示は`/reading`と同じ） |
| 精読ノート | `/seidoku/[date]` | 読解パッセージを段落ごとに区切り、Step1（本文＋段落要約）→Step2（論理の流れ）→Step3（語彙チェック）→記録欄の順で表示。本文直後に段落ごとの罫線付き要約欄を配置し、本文と要約の往復を減らすレイアウト。ブラウザ印刷（`window.print()`）でPDF保存する。`/api/pdf/seidoku`は`pdfkit`によるサーバー生成PDFだが、現在UIからリンクされていない未使用エンドポイント |
| 単語フラッシュカード | `/flashcards` | 前日出題分の語彙を翌日に復習できるカード形式ページ |
| 読み上げ（TTS） | `/api/tts` | Google Cloud TTSでパッセージ・例文を音声化（話者4種） |

**目標解答時間**（`lib/readingTime.ts`）: 第2部（長文読解）の見出しに「目標 N分」を表示する。`目標時間(分) = ceil(本文語数 / READING_WPM + 設問数 × MINUTES_PER_QUESTION[形式])`。定数は`READING_WPM = 200`、内容一致2.5分/問、空所補充1.5分/問（同ファイルで調整）。本文語数は`checkPassageWordCount`と共通の`countWords`（空白区切り）で数え、設問数は`readingQuestions.length`を使う。表示時に計算するだけでLLM生成には関与しない。問題用紙PDFはブラウザ印刷（`window.print()`）なので、見出しに入れることで画面とPDFの両方に表示される。語彙問題は対象外。

### ライティング

英検1級ライティング（大問4/5相当）対策。アプリが担当するのは**お題生成とPDF化まで**で、手書き解答の添削・採点はアプリの範囲外（別スキル`writing-correction-review`やChatGPT等、チャットベースのAIに手書き写真を貼って評価してもらう運用）。3機能とも生成はオンデマンド（ページを開いてボタンを押した時点で生成。cronによる自動生成はしていない）。

| 機能 | パス | 頻度の目安 | 概要 |
|---|---|---|---|
| 週次エッセイ | `/writing/essay` | 週1回 | 意見論述問題（大問5形式）のTOPIC文（"Agree or disagree: ~" / "Should ~?"）を生成。論拠は提示しない。200〜240語 |
| 毎日の表現トレーニング | `/writing/daily` | 毎日 | 論説文頻出構文・1級語彙のストック（`lib/writingExpressions.ts`）からローテーション選定した表現を使った短文作文の指示を生成 |
| 隔週要約 | `/writing/summary` | 隔週 | 3段落・300語程度のオリジナル英文パッセージを生成。要約は90〜110語 |

いずれもPDFは`app/api/pdf/writing/route.ts`（`pdfkit`によるサーバー生成、`?type=essay\|daily\|summary&date=...`）で出力し、GoodNotesに読み込んでApple Pencilで手書き解答する運用を想定している。

## アーキテクチャ

読解・語彙問題生成のコアロジックは `lib/claude.ts` に、ライティング機能の生成ロジックは `lib/writingGenerate.ts` に実装されている（互いに独立したサイブリングファイル。`lib/claude.ts`はライティング追加にあたり変更していない）。

### 生成モデル

- **語彙生成モデル**（`generateVocabOnly`・`retryVocabQuestion`）: 環境変数 `GENERATION_MODEL`（**未設定＝コード側デフォルトの`claude-opus-5`、v5.15**。Haiku 4.5・Sonnet 5・Opus 5の3モデル比較の結果、安定性・品質を優先してOpus 5に変更。経緯は下記「モデル選定の経緯」を参照）
- **読解生成モデル**（`generateReadingOnly`・`repairReadingQuestions`）: 環境変数 `READING_MODEL`（**未設定＝コード側デフォルトの`claude-sonnet-5`、v5.14**。経緯は下記「モデル選定の経緯」を参照）。v5.17から`generateReadingOnly`（初回生成・本文全体の再生成）だけ`output_config: { effort: 'medium' }`（定数`READING_EFFORT`）を指定する。thinkingは未指定のまま（Sonnet 5の既定のadaptive）。Sonnet 5は`budget_tokens`を受け付けない（400）ため、thinking量の調整はeffortで行う
- **注釈モデル**（解説・アノテーション生成）: 環境変数 `ANNOTATION_MODEL`（未設定＝コード側デフォルトの`claude-sonnet-5`を使用。v5.9で品質改善のためHaiku 4.5→Sonnet 5に変更）
- **記事取得AI生成フォールバックモデル**（v5.3）: `claude-sonnet-5` に固定（環境変数では切替不可）。RSS全滅時のみ発火する低頻度経路のため、コストより品質を優先

#### モデル選定の経緯（v5.1〜v5.15）

2026年7月にSonnet 5へ切り替え、9月にHaiku 4.5へ戻し、同月中に読解のみ再度Sonnet 5へ戻し、語彙はOpus 5へ切り替えるという経緯を辿った。

1. **2026-07-06**: Fableモデルで基準サンプル（`samples/fable5-v5/`）を作成して品質のものさしとし、Haiku 4.5とSonnet 5それぞれで生成した問題（`samples/regression-v5_1/`）と比較。誤答技法の多様性・正解選択肢のパラフレーズの質でSonnet 5が優位と判断し、本番の`GENERATION_MODEL`をSonnet 5に設定した（コミット`42ae53b`「Sonnet 5運用に向けた安定化」）。この時点でSonnet 5の生成時間がHaikuの3.5〜4倍（178.9秒 vs 51.7秒 等）であることは把握済みだった
2. **2026-08-17（v5.6）**: 読解生成が実測262秒に達する事例を確認し、`READING_RETRY_TIME_BUDGET_MS`（150秒）・`SOFT_TIMEOUT_MS`（270秒）の時間予算チェックを導入（Sonnet 5の遅さを前提に設計）
3. **2026-09-15**: 本番で`/api/generate`が270秒のソフトタイムアウトで失敗する障害が発生。Sonnet 5の生成時間が7月の実測からさらに悪化し250秒超（タイムアウトすることも）に達していたことが直接原因と判明。加えて、7月の比較でSonnet優位が最も顕著だった「誤答技法付きの詳細な解説」は、v5.11の解説簡素化で既に配信対象から外れており、Sonnet優位の根拠の大部分が失われていたことも判明した。改めて7月のサンプルを読み比べた結果、品質差自体は確認できるが「使い物にならない」ほどの断絶ではなく、日次cronでの生成失敗（＝その日の新しい問題が配信されない）というリスクの方が学習継続の観点で重いと判断し、`GENERATION_MODEL`を本番から削除してHaiku 4.5に正式統一した（語彙・読解の両方）
4. **2026-09-20（v5.14）**: Haiku 4.5統一後、読解本文の語数（空所補充形式、目標380〜470語）が不安定化し、実測273語・327語など大幅な範囲外でリトライを使い切って生成失敗する事例が発生。語彙側は出力量が小さく問題が出ていなかったため、`GENERATION_MODEL`とは別に読解専用の`READING_MODEL`を新設し、読解のみSonnet 5に戻した（語彙はHaiku 4.5のまま）。これにより読解生成の所要時間は再びSonnet 5相当（150〜260秒台）に戻るため、`/api/generate`の`SOFT_TIMEOUT_MS`（270秒）に対する時間的な余裕は9月15日以前の水準に戻ることになる
5. **2026-09-25（v5.15）**: 語彙生成を同一単語セット（3セット）でHaiku 4.5・Sonnet 5・Opus 5それぞれ3回ずつ比較。Haiku 4.5は初回下書きが15問全問「空所`____`なし＋正解語の埋め込み」でリトライを要し、リトライ後も15問中2問が空所なしのまま残った。Sonnet 5は3回中2回がadaptive thinkingで`max_tokens`（16,000）を使い切りJSON未完成で生成自体が失敗した。Opus 5は3回とも全問一発合格・欠陥ゼロ。1日分（5問・リトライ込み）の実コストはHaiku 約$0.071／Sonnet 約$0.155／Opus 約$0.186（Haikuの約2.6倍）だが、安定性・品質を優先して`GENERATION_MODEL`のデフォルトを`claude-opus-5`に変更した。語彙は読解（Sonnet 5、150〜270秒）と並列実行されるため、Opus 5の所要時間（約90〜110秒）は全体の所要時間を延ばさない

詳細な経緯・品質比較の具体例は [CHANGELOG.md](./CHANGELOG.md) のv5.12・v5.14を参照。比較に使った生成サンプルは`samples/regression-v5_1/`（Haiku/Sonnet）・`samples/fable5-v5/`（Fable基準）に保存されている（今後の参考のため削除せず保持）。

### 生成パイプライン（v5.2）

1. **語彙生成と読解生成を並列・独立実行**（vocabulary-first / Plan A）
   語彙問題は記事の内容に依存しないため、読解パッセージ生成とは別のAPI呼び出しに分離し `Promise.all` で並列実行する。1呼び出しあたりの処理量を減らしてタイムアウトリスクを下げつつ、レイテンシも短縮する（`generateVocabOnly` / `generateReadingOnly`）。
2. **WordBankの単語割り当てはコード側で実施**
   `sampleWordBank()` が日付をシードに `lib/wordbank.ts`（英検1級単熟語、品詞タグ付き1,300語超）から決定論的に抽選し、「正解語1＋同品詞の誤答候補3」を1グループとして5グループ（20語、重複なし）を構成する。LLMには語の選定を任せず、確定済みの4語セットを渡して文だけを作らせることで、設問間の単語重複や品詞の不統一を構造的に排除する。
   候補プールからは `CEFR_BELOW_C1_BLOCKLIST`（CEFR B2以下と判明した語）と、直近30日分の出題済み語（`app/api/generate/route.ts` の `getRecentlyUsedWords` がKV/`.cache`から収集し `USED_WORDS_SEED` と統合）を除外する（v5.2）。
3. **語彙は設問単位でバリデーション＋個別リトライ**
   5問全体を作り直すのではなく、違反した設問のみ最大2回リトライする（`retryVocabQuestion`）。
4. **読解選択肢の語数・誤答精度チェック**（内容一致形式のみ、v5.5で拡張、v5.12でリトライ方式を変更）
   選択肢が35語を超える数が1セットで3件以上ある場合、または誤答精度チェック（絶対表現の集中・sourceSpan欠落・distractorType単調・正解の本文丸写し・解説の字数超過）でエラーが検出された場合に読解を修正する。
   **設問単位の軽量修正を優先（v5.12）**: エラーメッセージから設問番号（`読解(N): ...`）が特定できるものは、`repairReadingQuestions`が該当設問1問だけを対象にした小さい修正リクエスト（該当設問のJSON＋エラー内容のみを渡し、その1問分のJSONだけを出力させる）で直す。設問単位で最大2回まで並列にリトライし、それでも直らない場合は直近の再生成結果（無修正よりは改善している可能性が高い）を採用する（`retryVocabQuestion`と同じ設計）。
   **本文全体の再生成（フォールバック）**: 上記の設問単位修正を経てもなお、タイトル・本文語数などエラーメッセージに設問番号を含まないグローバルな問題や、35語超過が3件以上残っている場合は、従来通り読解セット全体（本文＋全設問）を1回だけ再生成する（エラー内容を次回生成プロンプトに含める）。再生成後もエラー総数が改善しない場合は元の生成結果を採用する。
   **時間予算チェック（v5.6）**: 読解生成が異常に長引くケース（実測262秒経験あり）で本文全体の再生成を無条件に行うと`/api/generate`の`maxDuration`（300秒）を超過し、Vercelのプラットフォームタイムアウト（非JSON応答）でクライアント側`res.json()`が失敗する。生成開始からの経過時間が`READING_RETRY_TIME_BUDGET_MS`（150秒）を超えている場合、この本文全体の再生成は断念するが、この場合の下書きは誤答精度チェック等のエラーが検出済み＝壊れた問題である可能性が高いため、配信はせず`throw`して生成そのものを失敗させる（`route.ts`側でキャッシュへのフォールバック、なければJSONエラー応答）。**v5.12での変更点**: 設問単位の軽量修正はこの時間予算チェックの対象外（出力が1問分のみで数秒程度のため、常に実施する）。従来はエラーの原因が設問1問分に閉じていても、本文全体を再生成する重いリトライ（実測150〜260秒）しか手段がなく、初回生成自体が予算の150秒に達しているとリトライが一度も行われずに`throw`されていた（実際に発生した障害: 正解選択肢の本文5語一致・解説の字数超過のみが原因で生成全体が失敗）。設問単位の軽量修正を先に挟むことで、この種のエラーは本文全体の再生成を待たずに解消できるようになった。**既知の未解決リスク**: 本文全体を再生成したがエラー総数が改善しなかった場合（`afterTotal >= beforeTotal`）は、時間予算とは無関係にこの旧来パス（v5.5から存在）で元の下書きがそのまま採用される。同種の「壊れた問題を配信し得る」リスクが残っている。
5. **選択肢シャッフル**
   語彙は5問を通じて正解記号（A/B/C/D）が3回以上偏らないよう位置をあらかじめ均等割り当てしてからシャッフルし（`shuffleChoicesWithTarget` / `assignBalancedTargetLetters`、v5.2）、読解は従来通りランダムシャッフルする。解説文中の選択肢参照は数字(1〜4)で書かれる前提で、シャッフル後の番号に書き換える（`remapChoiceLetters`。UI表示（1〜4の数字）に合わせてv5.2でA/B/C/D参照から変更。旧レター参照が残っていた場合の安全網も維持）。
6. **注釈（解説）生成は語彙・読解でコンテキストを分離**
   `generateVocabAnnotations` と `generateReadingAnnotations` を独立した呼び出しに分割し、`generateAnnotations` が並列実行・結合する。バリデーション違反時は該当アノテーションのみ再生成する。問題本体とは別に `/api/annotations?date=...` で遅延生成される。
   **アノテーションキャッシュの鮮度検証（v5.3バグ修正）**: `annotations:{date}` キャッシュは対応する `questions:{date}` の `generatedAt` を保持し（`questionsGeneratedAt`）、読み出し時に現在の `questions.generatedAt` と一致する場合のみ使う。`questions:{date}` が同日中に再生成された場合（`forceRefresh` や、未キャッシュ状態への同時アクセスによる競合生成）でも、次回アクセスで自動的に古いアノテーションを検知して再生成するため、本文と選択肢/解説の記事が食い違う不整合を構造的に防ぐ。
7. **JSONパースの堅牢化（v5.2）**
   `parseJson`（`lib/claude.ts`）は語彙・読解・アノテーション全ての生成呼び出しで共通利用する。まず素の`JSON.parse`を試み、失敗時は```json ... ```/``` ... ```コードフェンスを検出してその中身を対象にし、さらに先頭`{`〜末尾`}`を抽出してから再パースする。各プロンプトにも「JSONオブジェクトのみを返す（前置き・コードフェンス禁止）」という指示を明記している。パース失敗時はレスポンス全文をログ出力する（`console.error`、原因調査用）。
   また、`choices`オブジェクトのキーが（解説文中の数字参照ルールに引きずられて）`"A"/"B"/"C"/"D"`ではなく`"1"/"2"/"3"/"4"`で返る場合があるため、`generateVocabOnly`のパース直後に`normalizeVocabChoiceKeys`でA/B/C/D表記へ正規化してから返す（answerも合わせて変換）。
8. **explanationの長さ上限（暴走出力・生成時間の長期化対策）**
   語彙・読解（両形式）の各解説文にプロンプト上の文字数上限（語彙550字/読解300字）を明記し、SELF-CHECKリストにも追加した（語彙はv5.9で【例文和訳】を追加したぶん400字→550字に緩和、読解はv5.11の解説簡素化に伴い450字→300字に短縮）。`checkExplanationLength`（`lib/claude.ts`）は語彙・読解ともハードエラーとしてリトライに接続済み（v5.10。語彙は`validateOneVocabQuestion`、読解は`collectHardErrors`経由）。
9. **誤答メタデータ（`choiceDrafts`）による精度チェック**（内容一致形式のみ、v5.5）
   読解生成の同一呼び出しで、各選択肢に本文根拠（`sourceSpan`）と、誤答には誤りの分類（`distractorType`: `SCOPE_SHIFT`/`AGENT_SWAP`/`CAUSAL_REVERSAL`/`TIMELINE_SHIFT`/`MODALITY_SHIFT`/`HALF_TRUE_COMPOSITE`/`PURPOSE_RESULT_CONFUSION`）と誤りの最小部分（`falseElement`）を出力させる（`ReadingChoiceDraft`型、追加のLLM呼び出しなし）。v5.17で選択肢の英文（`text`）は出力させないようにした（`choices`と同じ文字列の重複で、出力量を減らすため。`choices`とはA/B/C/Dの位置で対応付ける）。このメタデータはバリデーション専用で、シャッフル後に記号と対応しなくなるため最終保存データからは取り除く（`stripInternalFields`、旧`stripChoiceDrafts`）。
10. **本文タイトルの生成**（両形式共通、v5.7）
    本番EIKEN Grade 1の長文冒頭に付くタイトルを再現するため、読解生成の同一呼び出しで`title`（名詞句・短いフレーズ形式、6語以内目安、空所の答えや設問の結論を示唆しない）を出力させる（追加のLLM呼び出しなし）。`checkTitleValid`（空文字でない・10語以内）が違反を検知した場合、既存の読解リトライ機構（項目4）に接続して読解を1回だけ再生成する。従来は内容一致形式のみが対象だったこのリトライ機構を、タイトルチェックに限り空所補充形式にも適用するよう拡張した。フロントエンド（`/reading`・`/quiz/[date]`の問題表示・解答解説）はページ上部のRSS記事出典表示（`data.article.source`/`data.article.title`、`no-print`）とは別要素として、本文直前にこのタイトルを表示する。
11. **空所補充の本文語数をリトライ対象化**（v5.8）
    週次レビューで、空所補充形式の本文が段落数（3段落）こそ正しいものの総語数が550〜700語程度と、実際の英検1級本番Part 2（400〜450語）より明らかに長いことが判明した。従来のプロンプト指示（450-550語が許容範囲・500語が目標）自体が本番より長い目標値になっており、かつ機械チェック（`checkPassageWordCount`）も空所補充では警告ログのみでリトライに乗せていなかったため、実効性がなかった。プロンプト（`buildReadingOnlyStaticInstructions`の`fillInBlankInstructions`）の目標語数を400〜450語（各段落130〜150語目安、450語をハード上限）に修正した上で、`checkPassageWordCount`の空所補充判定レンジを380〜470語（バッファ込み）に変更し、`collectHardErrors`（項目4のリトライ機構）に組み込んでハードエラー化した。これにより空所補充でも語数超過・不足時に読解が1回だけ再生成されるようになった（既存の時間予算チェック・afterTotal比較・throw-then-fallback挙動をそのまま踏襲）。内容一致形式（`checkPassageWordCount`の550〜650語判定）には変更なし。
    **検証結果・既知の制約**: 本番モデル（`claude-sonnet-5`）で5回生成した結果、3/5が380〜470語のバッファ内（うち2/5が400〜450語の目標レンジ内）に収まり、以前の550〜700語からは大幅に改善した。ただし残り2/5は、並列実行している語彙生成が長引き（150秒超）読解の再生成に使える時間予算が残っていなかったため、語数が範囲外のまま`throw`されキャッシュへのフォールバックとなった（既存の時間予算チェック・v5.6の挙動をそのまま踏襲した結果）。また、1回のみのリトライでは語数が改善しない場合もあり（プロンプトへのエラーフィードバックだけでは必ず是正されるとは限らない）、これはLLMの語数カウント能力の限界に起因すると考えられる。将来的にさらなる安定化が必要な場合は、リトライ回数の増加や段落ごとの語数指定の強化を検討する。

12. **解説への日本語訳の追加**（v5.9）
    学習効果を高めるため、解説に日本語訳を含める。生成箇所は語彙・読解で異なる。
    - **語彙（生成時プロンプト、`buildVocabStaticInstructions`）**: `VocabQuestion.explanation`の**末尾**に`【例文和訳】`セクションを固定配置し、空所に正解語を入れた例文全体の自然な日本語訳を1文で出力させる（直訳調・逐語訳の禁止、空所記号を訳文に残さない、訳文中で選択肢番号を指す半角数字1〜4を単独で使わない、を明記）。few-shot見本（`samples/fable5-v5/*.fewshot.json`、計10問）にも同フォーマットを反映済み
    - **シャッフルとの干渉防止**: `remapChoiceLetters`は解説中の裸の数字1〜4（「3の」等）も選択肢参照とみなして書き換えるため、`【例文和訳】`以降を対象から除外する（`VOCAB_TRANSLATION_MARKER`で分割し、前半のみ再帰的にremapして後半をそのまま連結）。`verifyChoiceLabelConsistency`も同様に和訳セクションを照合対象外にする
    - **読解（アノテーション、`buildReadingAnnotationStaticRules`）**: 4択すべての和訳は既存の`readingChoiceExplanations[].choiceTranslation`（内容一致・空所補充の両形式）で生成・表示済みのため、データ構造は変更せず、プロンプト側で「正解・不正解を問わず4択すべてに必ず出力（省略禁止）」と訳文の品質基準（受動形の直訳禁止・無生物主語の直訳回避・1文60字超は2文に分割・出力前の読み返し）を明文化して補強した
    - **表示側の変更なし**: `explanation`は従来どおり単一文字列としてそのまま表示され（`/reading`・`/quiz/[date]`・`/flashcards`）、UI側にパース処理はない

13. **品質改善5点セット**（v5.10）
    v5.9公開後の試験生成レビューで見つかった不具合をまとめて修正した。
    - **`ANNOTATION_MODEL`の既定値をHaiku 4.5からSonnet 5に変更**: 読解`choiceTranslation`の訳文に「大惨事的なシナリオ」「認識された危険性にもかかわらず」のような直訳調が目立ったため。トークン単価はSonnet 5がHaiku 4.5のちょうど2倍（入力$2 vs $1、出力$10 vs $5 / 1Mトークン）で、実測（`VocabAnnotations`+`ReadingAnnotations`の1日分）でも総コストは約2倍（概算$0.06→$0.12/日）。アノテーションは1日1回の生成のため絶対額への影響は軽微
    - **語彙: 正解語（名詞）がコロケーション例の冠詞・動詞・前置詞を省略して裸で空所に入るバグを修正**（致命的な出題不成立バグ）: 例えば正解語`charlatan`のコロケーション例が`"be exposed as a charlatan"`なのに、生成された例文が`"...was eventually ____"`（`exposed as a`が脱落）になり、`charlatan`を代入すると非文になる事例を確認した。SELF-CHECK V1（自己検証プロンプト）はこの脱落を検出できていなかった。プロンプト（コロケーション例の動詞・前置詞・冠詞を省略しないことを明記）とV1の文言を強化した上で、`checkVocabBlankGrammar`（`lib/claude.ts`）を新規追加：コロケーション例が冠詞付きの名詞用法である場合のみ、空所直前が冠詞・限定詞で終わっているかを機械チェックし、`validateOneVocabQuestion`のハードエラーとして単問リトライに接続した
    - **読解解説の450字上限を実効化**: `checkExplanationLength`は従来「警告のみでリトライに乗らない」実装だったため、実測713〜848字の超過が放置されていた。語彙は`validateOneVocabQuestion`のハードエラーに、読解は`collectHardErrors`（両形式共通）に組み込み、既存のリトライ機構に接続した。1回のリトライで完全に450字以内へ収束するとは限らない（実測: 超過が減るが解消しないケースがある）ことを確認済みで、これはv5.8で文書化した本文語数と同種のLLMの分量制御の限界に由来すると考えられる
    - **正解語のタイポ検知を追加**（警告→ハードエラー、語彙のみ）: 正解語`sporadic`が解説文中で`spooradic`と誤記される事例を確認した。`wordbank.ts`側の語自体は正しいスペルであることを確認済み（1300語超をmacOSの辞書と突合し、静的データの誤字は検出されず）。`checkAnswerWordTypo`を追加し、編集距離1以内の別綴りが解説文中に出現していないかを検査する。一般的な英単語との偶然の編集距離1衝突（例: `retort`と`report`）による誤検知を避けるため、検査対象は「英単語の直後に空白なしで日本語の仮名が続く」箇所（この解説文体特有の用語参照パターン）に限定した
    - **解説中の誤答参照順を番号昇順に整列**: プロンプトで「番号順（1→2→3→4）に記述する」よう指示しているが、モデルが順不同で出力する事例があった。`reorderExplanationChoiceSegments`（`lib/claude.ts`）を追加し、`【】`区切りのセグメントのうち`【N: word】`形式（誤答参照）のものだけを番号昇順に並べ替える（`【正解】`/`【紛らわしいペア】`/`【例文和訳】`等の非数字セグメントは元の位置のまま）。`shuffleChoices`/`shuffleChoicesWithTarget`内で`remapChoiceLetters`の直後に適用する
    - **簡体字混入チェック（`SIMPLIFIED_ONLY_CHARS`）の誤検知を修正**: 「医学」「与える」「写真」「国」「当」「来る」「双子」「番号」等、日本の新字体が中国語簡体字とたまたま同一の字形に収斂した11字（学/国/会/当/万/写/医/来/双/号/与）が誤って含まれており、通常の日本語文で頻発誤検知していた。日本語の標準字体に存在しない字形（偏の置換等で真に簡体字専用のもの）のみを残すようリストを是正した
    - **副次的な改善**: `generateVocabAnnotations`/`generateReadingAnnotations`にモデル・トークン使用量のログ（`logUsage`）を追加した（従来はレスポンス長のみで、モデル別コストの実測ができなかった）
    - **検証**: ローカル`next dev`から複数回`/api/generate?refresh=true`・`/api/annotations`を実行し、(1)語彙explanationが全問550字以内かつ末尾`【例文和訳】`、誤答番号が昇順であることを複数セットで確認、(2)`checkVocabBlankGrammar`のロジックを実際の`charlatan`バグ再現ケースで単体検証（検出）、正常な不可算名詞ケース（誤検知なし）も確認、(3)読解explanationが450字超過時に実際にリトライが発火し文字数が縮む（ただし常に450字以内に収まるとは限らない）ことを確認、(4)Sonnet 5移行後の`choiceTranslation`が直訳調から改善したことを目視確認、(5)簡体字チェックの是正後リストで誤検知が解消したことを確認

14. **読解explanationの簡素化**（v5.11）
    v5.10で読解解説を450字上限のハードエラーにしたものの、内容一致形式は「4択すべてに技法ラベル付きの理由説明」という旧仕様そのものが分量として大きく、実測500〜840字が残った（1回のリトライでは解消しないケースが大半）。分量を根本から減らすため、不正解の理由説明を丸ごと廃止し、正解の根拠1文（本文の直接引用は禁止し趣旨を要約）＋4択すべての日本語訳のみに絞った（`READING_EXPLANATION_FORMAT_BLOCK`、`lib/claude.ts`。内容一致・空所補充の両フォーマットで共有）。訳文は語彙の【例文和訳】と同じ品質基準（直訳調禁止・受動形の直訳禁止）を踏襲する。上限も新しい分量に合わせて300字（目安150〜250字）に短縮した。few-shot見本（`samples/fable5-v5/*.fewshot.json`）の読解解説6問も新フォーマットに更新済み。
    - **選択肢タグの意味変更に伴うコード調整**: 解説中の`【N: ...】`タグの中身が英語の抜粋（旧仕様）から日本語訳（新仕様）に変わったため、`verifyChoiceLabelConsistency`（タグ内容と選択肢の英文を突き合わせる警告）は読解には意味を持たなくなった（翻訳文と英文は文字列として一致しようがないため常に誤警告になる）。読解のシャッフル経路（`shuffleChoices`）ではこの呼び出しを、4つの番号タグが過不足なく揃っているかだけを確認する軽量チェック（`checkReadingExplanationChoiceCoverage`、警告のみ）に置き換えた。語彙側（`shuffleChoicesWithTarget`）の`verifyChoiceLabelConsistency`はそのまま維持（語彙のタグは引き続き英単語のため意味を持つ）
    - **既知のリスク（監視事項）**: 訳の付け先を選択肢番号と取り違える事例を1件確認した（4択中2つの訳が入れ替わっていた）。選択肢原文との照合を促す自己検証指示をプロンプトに追加したところ、その後の複数回の生成では発生しなかったが、`checkReadingExplanationChoiceCoverage`は番号の過不足のみを検知し内容の対応関係までは検証できないため、今後も再発しうる残存リスクとして記録する
    - **検証**: ローカル`next dev`で内容一致・空所補充の両形式を試験生成し、解説がいずれも300字以内（実測120〜260字程度）に収まること、4択すべてに日本語訳が付くこと、不正解の理由説明が含まれないことを確認した

15. **読解ハードエラーのリトライを設問単位の軽量修正に変更**（v5.12）
    本番で「読解のハードエラーが未解決のままリトライ時間予算を超過した」という生成失敗（`正解選択肢が本文と5語以上連続一致`・`解説が字数上限超過`）が発生した。原因を調査したところ、項目4の読解リトライは「本文＋全設問を丸ごと再生成する（32000トークン）」という1本の重いリトライしかなく、実測150〜260秒かかることがあった。一方でこのリトライには`READING_RETRY_TIME_BUDGET_MS`（150秒）の時間予算チェックがあり、初回生成自体がこの予算に達しているとリトライは一度も行われず即座に`throw`されていた。実際の障害はいずれも設問1〜2問分に閉じた原因（正解選択肢の言い換え不足・特定の設問の解説が長い）だったにもかかわらず、修正のたびに本文全体を再生成する必要があり、時間予算を使い果たしやすかったことが根本原因だった。
    - **設問単位の軽量修正（`repairReadingQuestions`）を追加**（`lib/claude.ts`）: エラーメッセージの先頭`読解(N)`から設問番号を機械的に抽出し（`groupReadingErrorsByQuestionNumber`）、該当設問だけの小さいJSON（`number`/`question`/`choices`/`choiceDrafts`/`answer`/`explanation`）とエラー内容だけを渡し、その1問分のJSONのみを出力させる。出力トークン数が小さいため所要時間は数秒程度で、本文全体の再生成（150〜260秒）に比べて大幅に速い。`retryVocabQuestion`と同じ設計で設問ごとに最大2回まで並列にリトライし、それでも直らない場合は直近の再生成結果（無修正の下書きより改善している可能性が高い）を採用する。
    - **リトライの優先順位を変更**: まず設問単位の軽量修正を（時間予算チェックなしで常に）実施し、それでも残ったタイトル・本文語数などのグローバルなエラー、または35語超過が3件以上残っている場合にのみ、従来通り本文全体の再生成を時間予算チェック付きで行う。設問単位のエラーの大半はこの段階で解消されるため、本文全体の再生成が必要になる頻度・それに伴う時間予算切れによる生成失敗の頻度の両方が下がる。
    - **既存の抜け穴を修正: 全リトライ後の最終ハードエラー確認を追加**: 従来は「本文全体の再生成を試みたがエラー総数が改善しなかった」場合、`throw`されずに警告ログのみでハードエラーが残った下書きがそのまま配信される抜け穴があった（v5.5から存在）。Step 3の末尾で、採用が決まった下書きに対する最終確認を追加し、設問単位修正・本文全体再生成のどちらを尽くしてもなおハードエラーが残っていれば必ず生成を失敗させるようにした。
    - **検証**: `npx tsc --noEmit`・`npx eslint lib/claude.ts`でエラーがないことを確認した。さらにローカル`next dev`で`/api/generate?refresh=true`を実際に実行し、内容一致形式で総所要時間66秒・`200 OK`で生成できることを確認した。読解の設問1・2でハードエラー（うち設問1は5語一致、詳細はCHANGELOG参照）が検出され、`repairReadingQuestions`が発火（設問単位修正の追加コストは約11秒、本文全体の再生成へのフォールバックは発生せず）。配信されたJSONを独立スクリプトで再検証し、4問全問で本文との5語以上連続一致がないこと・explanationが4問とも300字以内であることを確認した。詳細は[CHANGELOG.md](./CHANGELOG.md)のv5.12を参照。

16. **空所補充の段落ごと空所配置を機械チェック化**（v5.13）
    本番で、空所補充読解の段落2に空所2個・段落3に空所0個という配置崩れが配信される事故が発生した。調査の結果、「各段落に空所1つずつ」というルールはプロンプト指示（`buildReadingOnlyStaticInstructions`）とSELF-CHECKリストのみに依存しており、機械的な検証コードが一度も存在しなかったことが判明した（モデルをHaiku 4.5に統一した直後の発生だが、この制約自体はSonnet運用時から未検証だった）。
    - **`checkFillInBlankParagraphDistribution`を追加**（`lib/claude.ts`）: `readingPassage`を既存UI（`app/reading/page.tsx`等）と同じ規約（`'\n'`分割・空行除外）で段落に分割し、段落数が3であること、各段落の`(1)`〜`(3)`出現数がちょうど1個ずつであること、合計出現数がちょうど3個であることを検証する。違反時は段落ごとの内訳をエラーメッセージに含める
    - **`collectHardErrors`（fill-in-blank分岐）に接続**: エラーメッセージが`読解(N)`形式でないため`groupReadingErrorsByQuestionNumber`により自動的に`global`側へ分類され、設問単位の軽量修正（v5.12）ではなく本文全体の再生成（既存の時間予算チェック・afterTotal比較・最終throw確認を含む既存経路）で解消を試みる
    - **検証**: `npx tsc --noEmit`でエラーがないことを確認した。今回の不具合（段落1:1個/段落2:2個/段落3:0個）を再現したサンプル文字列で検証ロジックを単体実行し、配置崩れが検出されること・正しい配置ではエラーが出ないことを確認した。新規プロンプト変更を伴わない後処理ロジックのため、実API呼び出しを伴う生成テストは行っていない。詳細は[CHANGELOG.md](./CHANGELOG.md)のv5.13を参照。

### 記事取得の3段階フォールバック（v5.4、`lib/rss.ts`）

読解パッセージの元記事は、以下の優先順位で取得する。

1. **Step A: ジャンル固有のリアルタイムRSS**（`tryFeeds`） — 曜日ごとに割り当てられたジャンルのフィード3件（`GENRE_FEEDS`）を順に試し、最初に本文が抽出できたものを採用する。
2. **Step B: AI生成記事**（`generateArticleWithAI`、`lib/claude.ts`） — Step Aの3件が全滅した場合のみ実行。`GENERATION_MODEL`（環境変数で切替可能）ではなく **Claude Sonnet 5に固定**し、`samples/fable5-v5/`の読解few-shotの文体を参考にした550〜650語のオリジナル記事を生成する。v5.2の語彙・読解生成で導入したV1〜V3自己検証ステップ（本文中の統計・固有名詞・具体的事実の捏造がないかの自己チェック）を記事生成にも適用している。発生頻度が低い経路のため、コストよりも品質・事実捏造の少なさを優先してモデルを固定している。
3. **Step C: BBC News/World固定フォールバック**（`tryFeeds`） — Step Bも失敗した場合（Claude APIエラー等）のみ実行。

どのStepで記事を取得できたかは`console.log('[ArticleSource] step=...')`で毎回記録する（週次レビューでStep B/Cの発生頻度を追跡できるようにする目的。[docs/weekly-review-checklist.md](./docs/weekly-review-checklist.md)参照）。

**v5.4: フィード重複の解消**。週次レビューで、火曜「サイエンス・テクノロジー」のBBC Scienceと木曜「環境・気候」のBBC Environmentが完全同一URL、火曜のScientific American 2・3件目がhttp/https違いのみの同一URL、土曜「文化・社会」と日曜「教育・テクノロジー」の両方でTIMEが使われジャンル純度を下げていた（8/1にエネルギー地政学記事の混入実例あり）ことが判明。それぞれNPR Science・Guardian Science・Ars Technicaに差し替えて解消した（詳細は[CHANGELOG.md](./CHANGELOG.md)参照）。

`lib/rss.ts`は`Article`型を通じて`lib/claude.ts`と相互参照する（`claude.ts`はStep B実装のため`rss.ts`の`Article`型を、`rss.ts`はStep B呼び出しのため`claude.ts`の`generateArticleWithAI`を参照）。実行時の循環importを避けるため、`claude.ts`側は`import type { Article }`と型のみのimportにしている（`Article`はinterfaceでランタイム値を持たないため、type importにすればコンパイル時に消去され、`rss.ts`→`claude.ts`の一方向のみが実行時に残る）。

テスト用に以下をexportしている（`genreIndexOverride`で特定ジャンルを強制指定して個別検証できる）:
- `tryGenreFeedsOnly(genreIndex)` — Step Aのみを単体実行（フォールバックしない）
- `debugFetchFeed(url)` — フィードURL単体の疎通確認（`scripts/check-feeds.ts`で全フィード一括確認に使用）
- `generateArticleWithAI(genre, dayIndex)`（`lib/claude.ts`） — Step Bのみを単体実行

### プロンプトキャッシング

不変部分（生成ルール・few-shot見本）は `cache_control: { type: 'ephemeral' }` を付けた system ブロックに分離し、記事本文など日次で変わる部分と分けることで入力コストを削減している。

### few-shotサンプル

`samples/fable5-v5/*.fewshot.json` を `lib/claude.ts` からモジュールとして直接importし、cache_control対象の静的プロンプトに埋め込んでいる（ビルド時にバンドルされ、リクエスト時にファイルI/Oは発生しない）。`samples/regression-v5_1/` にはモデル切り替え時の回帰確認用の生成サンプルが保存されている。

v5.17で`fillinblank-2.fewshot.json`と`content-culture.fewshot.json`の読解部分を書き直した（語彙部分は変更なし）。見本自体が「空所の隣の1文だけで正解が決まる」「真逆・無関係の誤答」「誤答に極端な語が集中」「is what caused型」「控えめな表現が正解だけ」という偏りを含んでおり、プロンプトを直しても生成結果が引きずられるため。空所補充の見本は空所(3)を話の展開を問う空所に作り直し（本文の一部も変更）、各設問に`blankType`・`evidenceSentences`を付けた。`lib/claude.ts`内の空所補充JSON例（生物発光の話題）も同じ方針で書き直した。

v5.21で、空所補充の見本の(1)の誤答"send more patients directly to their GP"（本文と逆向き）を"shorten the wait for pharmacy consultations"（同じ向きで対象がずれている）に、JSON例の(1)の誤答"have little use outside the ocean"（逆向き）を"help the animals navigate in total darkness"（同じ向きで根拠がない）に差し替え、逆向きの誤答をどちらも1セット1つ（(3)）にした。内容一致の見本はQ1の誤答Dを1語延ばし、Q2の正解を34語から29語に縮めて、4問とも正解が一番長くも一番短くもないようにした。`lib/claude.ts`内の内容一致JSON例も誤答Bを延ばして同じ基準に合わせた。

## インフラ設定

- **Vercel Fluid Compute**: 有効（Vercelプロジェクト設定）
- **maxDuration**: `300`秒（`/api/generate`、`/api/annotations`。Fluid Compute前提の設定）
- **ソフトタイムアウト（v5.6）**: `/api/generate`の`maxDuration`（300秒）にVercelのプラットフォームタイムアウトで到達すると応答本文がJSONでなくなり、クライアントの`res.json()`が`SyntaxError`で失敗する（本番で発生・`npx vercel logs`で特定）。`app/api/generate/route.ts`は`generateQuestions`を`SOFT_TIMEOUT_MS`（270秒）で`withTimeout`ラップし、必ずルート自身が先にJSONで応答（キャッシュへのフォールバック、またはJSON形式のエラー）できるようにしている
- **生成失敗時の過去分フォールバック（v5.14）**: 上記のキャッシュフォールバックは当日分のキャッシュしか見ないため、当日分が1件も無い状態で生成が失敗すると従来は500エラーJSONがそのままクライアントに届いていた。`findFallbackQuestions`（`app/api/generate/route.ts`）が`question_dates`を新しい順に遡り、最初に見つかった過去分を`isFallback: true`・`fallbackDate`付きで返す。過去分も1件も無い場合のみ500エラーを返す。`app/reading/page.tsx`は`isFallback`時に「本日分の生成に失敗したため、前回の問題を表示しています」という控えめな注意書きを表示する
- **失敗マーカーによる再生成抑制（v5.16）**: 生成に失敗すると`failed_attempt:{日付}`（TTL 15分、ローカルは`.cache/failed-attempt-{日付}.json`に期限時刻）を記録し、その間の`/api/generate`（`?refresh=true`なし）は再生成を試みず即座に過去分フォールバックを返す（過去分も無い場合は503）。失敗日にアクセスのたびに数分の生成とAPI課金が繰り返されるのを防ぐため。cron（v5.18から`?cron=true`）と画面の再生成ボタン（`?refresh=true`）は明示的な再試行要求としてマーカーを無視する（0〜8時のアクセスで立ったマーカーにより、1日1回のcronが抑制されないようにするため）。TTLは環境変数`FAILURE_MARKER_TTL_SEC`で上書き可能（ローカル検証用、本番は未設定）
- **失敗イベントのKV記録（v5.16）**: Vercelのランタイムログは保持期間が短く（1時間未満の実績あり）翌日には追えないため、生成失敗ごとに`failure_log:{日付}`（1日最大20件、TTL 7日）へ`kind`（timeout/error）・エラー文・`stage`（未完了だったステップ）・`generationElapsedMs`・`vocabInitialMs`・`readingInitialMs`（未完了ならnull）を追記する。同じ内容を`[generate] failure detail:`としてログにも出す。語彙・読解は並列実行のため、未完了側の所要時間は「失敗時点の経過時間を超えていた」形で記録される
- **生成記録のKV保存（v5.17）**: 成功・失敗を問わず、生成1回ごとに`generation_log:{日付}`（配列、1日最大20件、TTL 30日。ローカルは`.cache/generation-log-{日付}.json`）へ、日付・問題タイプ・結果（success/timeout/error/skipped）・生成のきっかけ（`trigger`: cron/refresh/access。v5.18）・総所要時間・読解初回生成の`output_tokens`/`stop_reason`/所要時間・設問単位の修正にかけた設問数・本文全体の再生成の回数・読解の各呼び出し（初回/再生成）の値を追記する（`appendGenerationLog`、`app/api/generate/route.ts`）。読解が上限ぎりぎりかどうかを日ごとに追えるようにするため。あわせて、選択肢の偏りの機械チェック（`[ReadingCheck]`）の全項目（`readingChecks`）と`warn=true`になった項目の一覧（`readingCheckWarnings`、"q=N チェック名"）、読解の既存の警告（正解が単独最長・選択肢の語数・絶対語・本文語数・冠詞・簡体字・解説の字数。`readingLegacyWarnings`）も記録する。Vercelのログは1時間も残らないため、警告の集計はこの記録で行う。書き込みに失敗しても警告ログのみで、生成結果の返却は止めない。値は`generateQuestions`の`timings.reading`（`ReadingGenerationStats`）から取る。v5.19から、`result`が`error`/`timeout`の記録に`errorMessage`・`stage`・`remainingHardErrors`（最後に確認した時点のハードエラー。先頭に「構造: 」「質: 」を付ける。チェックまで進まなかった場合は空）を入れる。生成を始める前の失敗（記事取得など）も記録する。全ての記録に`readingQualityWarnings`（修正・作り直しの後も残ったが配信した質の問題）と、読解本文の語数`readingPassageWordCountInitial`・`readingPassageWordCountFinal`（初回生成の時点・修正と作り直しが終わった時点。そこまで進まなかった場合はnull）を入れ、v5.20から`discourseType`・`discourseTypesExcluded`（空所補充でモデルが選んだ種類・直近で使ったため選ばせなかった種類）・`readingBalance`（内容一致の極端化・控えめな表現の配分の修正。対象の設問、前後の回数、行わなかった理由）も入れる。修正の理由そのものは`readingRepairs`の`reasons`に入る。また`readingRepairs`の各項目に`attempts`（修正の回数）・`resolved`（指摘がすべて直ったか）・`unresolved`（直らなかった指摘）を入れる
- **max_tokens**: 生成系呼び出しは用途ごとに異なる（読解生成 32,000 / 語彙生成 16,000 / 読解アノテーション 20,000 / 語彙アノテーション 8,000。詳細は `lib/claude.ts` 内の各Anthropic API呼び出しを参照）。語彙・読解の両方で`stop_reason === 'max_tokens'`（出力打ち切り）を検知した場合は明示的にエラーログを出す
- **Cron（v5.18）**: `vercel.json` で毎日 `23:00 UTC`（JST 08:00）に `/api/generate?cron=true` を叩き、当日分が無いときだけ生成する。当日分が「その日の生成に成功したもの」（`isFallback`でなく、`generatedAt`の日本時間の日付が当日）として保存済みなら何もせず、`generation_log`に`result: "skipped"`・`trigger: "cron"`・`note`（保存済みのため何もしなかった旨）を記録する。夜中（0〜8時）に画面を開いて生成された分を8時に上書きしないため（v5.17以前は`?refresh=true`で毎回作り直していた）。失敗マーカーは従来どおり無視する。画面の再生成ボタン（`?refresh=true`）は従来どおり必ず作り直す（ライティング3機能はオンデマンド生成のみで、cronは設定していない）
- **生成中の目印（v5.18）**: 生成を始める前に`generating:{日付}`を`SET NX`（TTL 300秒＝`maxDuration`と同じ。ローカルは`.cache/generating-{日付}.json`に期限時刻）で置き、取れなければ2本目の生成を始めず、当日分があればそれを、なければ過去分フォールバックを返す（どちらも無ければ503）。cron・再生成ボタン・画面を開いたときのいずれも対象で、`generation_log`に`result: "skipped"`と理由を記録する。生成が成功しても失敗しても、終わったら自分が置いた目印だけを消す。目印を取った直後に当日分を読み直し、待っている間に別の生成が保存していれば作り直さない（再生成ボタンを除く）。KVが使えない場合は抑制しない。なお、ソフトタイムアウト時は`generateQuestions`自体は止まらず裏で走り続けるが（結果は保存しない）、目印はその時点で消える
- **`serverExternalPackages: ['pdfkit']`**（`next.config.ts`）: pdfkitは標準14フォントのAFMメトリクスを`fs.readFileSync(__dirname + '/data/...')`で実行時に読み込むが、Turbopackにバンドル・トレースされると`__dirname`が仮想パスに書き換えられ`ENOENT`になるため、ネイティブ`require`のまま解決させて回避している（`lib/pdfKit.ts`を使う`/api/pdf/seidoku`・`/api/pdf/writing`の両方に必要）

## 環境変数

コード内 `process.env` 参照から実際に使用されているものを列挙する。

| 変数名 | 用途 | 未設定時の挙動 |
|---|---|---|
| `ANTHROPIC_API_KEY` | Anthropic API認証 | 必須（未設定だとAPI呼び出しが失敗） |
| `GENERATION_MODEL` | 語彙生成に使うモデルID | 未設定時は `claude-opus-5` にフォールバック（v5.15。旧: `claude-haiku-4-5`） |
| `READING_MODEL` | 読解生成・読解リトライ/単問修正に使うモデルID | 未設定時は `claude-sonnet-5` にフォールバック（v5.14。旧: `GENERATION_MODEL`と共通で`claude-haiku-4-5`） |
| `ANNOTATION_MODEL` | 解説・アノテーション生成に使うモデルID | 未設定時は `claude-sonnet-5` にフォールバック（v5.10。旧: `claude-haiku-4-5`） |
| `KV_REST_API_URL` | Vercel KV（Upstash）接続の有無判定 | 未設定時はローカルの `.cache/` ディレクトリへのファイル書き込みにフォールバック |
| `GOOGLE_TTS_API_KEY` | Google Cloud Text-to-Speech API認証（`/api/tts`） | 未設定時は500エラーを返す |

`KV_REST_API_URL` を含むVercel KV関連の他の変数（`KV_REST_API_TOKEN`等）はVercel連携時に自動設定される。

**運用ルール（v5.12）**: `GENERATION_MODEL`・`READING_MODEL`・`ANNOTATION_MODEL`等、生成に使うモデルをVercelの環境変数で上書き（コード側デフォルトから変更）する場合は、その理由と検証結果（品質比較・生成時間の実測等）を**コミットメッセージかCHANGELOG.mdに必ず残すこと**。2026-07-06に`GENERATION_MODEL=claude-sonnet-5`が本番に設定された際はこの記録が残っておらず、2026-09-15のタイムアウト障害の原因調査で経緯の特定（Vercel CLIには環境変数の変更履歴が残らないため、`git log`と`samples/`ディレクトリの成果物のタイムスタンプから状況証拠を積み上げる必要があった）に時間を要した。詳細は[CHANGELOG.md](./CHANGELOG.md)のv5.12・v5.14を参照。

## バリデーション方針

生成品質の担保は「機械的にチェックできるものはコード側、意味的な妥当性はプロンプト側」で役割分担している。

**コード側（機械的チェック、`lib/claude.ts`）**
- 語彙: 空所の存在・個数、正解語の露出（v5.15: 単語の語頭で正解語・活用形/派生形の語幹と一致するもののみを露出とみなす。旧実装の先頭5文字の部分一致は"intervene"→"international"等の誤検知があった）、選択肢4つの重複なし、指定語プール外の語がないか、設問間の20語重複なし（`validateOneVocabQuestion` / `validateVocabQuestions`）
- 読解: 選択肢の語数上下限（15〜35語）・選択肢間の語数バランス（差12語以内）（`validateChoiceLength`）
- 読解: 「正解=最長」になっていないか（内容一致形式のみ。過半数で警告）（`checkCorrectIsLongest`）
- 読解: 極端語（"always"/"never"等の絶対語）の使用チェック（内容一致形式のみ。警告のみ）（`checkAbsoluteWords`）
- 本文語数チェック（内容一致550〜650語の範囲外で警告のみ／空所補充380〜470語の範囲外は**リトライ対象**、v5.8）（`checkPassageWordCount`、v5.2）
- 中国語簡体字混入チェック（ベストエフォートのブロックリスト照合。警告のみ）（`checkCjkSimplifiedContamination`、v5.2）
- 空所直前の冠詞(a/an)による選択肢の文法的排除チェック（語彙・穴埋め読解の両方。警告のみ）（`checkArticleAgreement`系、v5.2）
- 誤答分類ラベルのホワイトリスト照合（語彙2種／読解内容一致5種。警告のみ）（`checkVocabLabelWhitelist` / `checkReadingContentLabelWhitelist`、v5.2）
- 選択肢シャッフル後の番号（1〜4）と解説文中の参照の同期チェック（`verifyChoiceLabelConsistency`）
- 解説と設問のマッピング整合性チェック（`validateExplanationMapping`）
- 読解: 誤答3つ中2つ以上に絶対表現（always/never/every/entirely/completely/solely/regardless of等）を含んでいないか（内容一致形式のみ。**リトライ対象・設問単位の軽量修正、v5.12**）（`checkWrongChoiceAbsoluteWords`、v5.5）
- 読解: 誤答の`sourceSpan`（根拠にした本文箇所）が欠落・空でないか（内容一致形式のみ。**リトライ対象・設問単位の軽量修正、v5.12**）（`checkChoiceDraftSourceSpans`、v5.5）
- 読解: 誤答3つの`distractorType`がすべて同一になっていないか（内容一致形式のみ。**リトライ対象・設問単位の軽量修正、v5.12**）（`checkDistractorTypeDiversity`、v5.5）
- 読解: 正解選択肢が本文と5語以上の連続語句を共有していないか（簡易文字列一致検査。内容一致形式のみ。**リトライ対象・設問単位の軽量修正、v5.12**）（`checkCorrectChoiceCopiesPassage`、v5.5。v5.17で正規化を修正し、語中のアポストロフィで語が割れなくなった: "football's"→"footballs"）
- 読解: 選択肢の偏りの機械チェック（`lib/readingChoiceChecks.ts`の`runReadingChoiceChecks`、v5.17。**両形式・警告ログのみで再生成しない**。1週間ほど集計してからリトライ対象にするか判断する）。1チェック1行で`[ReadingCheck] date=… type=… q=… check=… value=… warn=…`を出力し、`warn=true`の行は`console.warn`
  - 内容一致: `correct_passage_max_run`（正解と本文の最長連続一致語数。5語以上で警告）、`wrong_extreme_words`/`wrong_extreme_words_total`（誤答中の極端な語。対象語は定数`EXTREME_WORDS`、1セット合計2回超で警告）、`wrong_assertive_words`（誤答中の断定語。対象語は定数`ASSERTIVE_WORDS`、v5.20）、`wrong_overstated_total`（極端な語と断定語の合計。両方の一覧にある語は1回と数える。1セット2回超で警告、v5.20）、`wrong_is_what_caused`/`wrong_is_what_caused_total`（誤答中の「X is what (first/originally) caused/led/prompted/made Y」型。1セット1回超で警告）、`hedge_distribution`（控えめな表現 may/might/can/could/appears/seems/likely/tends to/suggests が正解・誤答に出てくる回数。正解に1回以上・誤答に0回で警告。`generation_log`の`readingHedges`にも記録）
  - 空所補充: `blank_neighbor_overlap`（正解の内容語のうち、空所を含む文とその直前・直後の文に出てくる割合。ストップワード除去・簡易な語尾処理あり。仮しきい値0.5以上で警告）、`blank_type`・`evidence_sentences`（設問ごとの記録。空所を含む文の番号も併記）、`discourse_blank_count`（0なら警告）、`discourse_type`（モデルが選んだ種類。5種類以外なら警告、v5.20）、`discourse_restricted_words`（escalation以外を選んだ日に、選択肢に"beyond" "confined" "solely"があれば警告、v5.20）、`multi_sentence_evidence_count`（根拠が2文以上の設問数。0なら警告）、`distractor_types`（誤答3つの型。欠落・不正値で警告）、`distractor_opposite_total`・`distractor_off_topic_total`（1セットで2つ以上なら警告）
  - 空所補充の`blankType`（`content`/`discourse`）と`evidenceSentences`（根拠になる本文の文番号。1始まり・段落をまたいで通し番号・空所を含む文自体は含めない）、`distractorTypes`（誤答の記号→`unsupported`/`contradicts_later`/`relation_error`/`opposite`/`off_topic`）は、このチェックのためにLLMに出力させる内部フィールド。`choiceDrafts`と同じく最終出力から取り除き（`stripInternalFields`）、画面・PDF・KVには残らない
- 読解: 解説（explanation）が文字数上限（300字）を超えていないか（両形式共通。**リトライ対象・設問単位の軽量修正、v5.12**）（`checkExplanationLength`、v5.10でハードエラー化）
- 読解: タイトルが10語以内か（両形式共通。**リトライ対象・本文全体の再生成**）（`checkTitleValid`、v5.7）
- 読解: 空所補充の本文語数が380〜470語の範囲内か（空所補充形式のみ。**リトライ対象・本文全体の再生成**）（`checkPassageWordCount`、v5.8）
- 読解: 空所補充が段落数3・各段落ちょうど1個の空所配置になっているか（空所補充形式のみ。**リトライ対象・本文全体の再生成**）（`checkFillInBlankParagraphDistribution`、v5.13）
- 読解: 極端化と控えめな表現の配分（内容一致形式のみ。**設問単位の軽量修正の対象。本文全体の再生成はしない**、v5.20）（`planBalanceRepairs`、`lib/readingChoiceChecks.ts`）: 誤答の極端な語（`EXTREME_WORDS`）と断定語（`ASSERTIVE_WORDS`）の合計が1セット2回を超えたら、語の多い設問から順に超過分がなくなるまで修正する。控えめな表現が正解に1回以上・誤答に0回なら、誤答に控えめな表現を入れる修正を足す。修正は1セット2問まで（`BALANCE_REPAIR_MAX_QUESTIONS`）、経過時間が180秒（`BALANCE_REPAIR_ELAPSED_LIMIT_MS`）を超えていたら修正せず記録だけ残す。直らなければ質の問題として`readingQualityWarnings`に記録して配信する
- 読解: discourseTypeの出力が5種類のどれでもない場合と、直近で使った種類を選んだ場合は、失敗にせず`readingLegacyWarnings`に記録する（空所補充形式のみ、v5.20）
- 読解: 空所の表記を`( N )`にそろえる（空所補充形式のみ。`normalizeBlankMarkers`、v5.20）。生成の最後と、`loadQuestions`で保存済みの過去分を読むときの両方で行う
- 読解: 構造チェック（両形式。**リトライ対象。直らなければ生成を失敗させる**）（`collectReadingStructureErrors`、v5.19）: タイトルが空でない、本文が空でない、設問数（内容一致4問・空所補充3問）、各設問の設問文、選択肢がA〜Dの4つ揃っている、正解の記号がA〜D、解説がある、空所補充は本文に(1)(2)(3)が1回ずつ出ている

**プロンプト側（意味的チェック）**
- 誤答の作り方（ラベルの配分、本文由来の要素の使い方）
  - 空所補充（v5.17）: 3つのうち最低1つは話の展開を問う空所にする。正解は空所の直前・直後の1文だけでは決まらない形にし、隣の文の内容語を使わない。discourse型は、正解の内容が本文のどの1文にも明示されていないものに限る（"In other words"等の直後で主題文を言い換えるだけの空所は認めない）。誤答は型1「本文の語を使うが支持されない主張」・型2「後の文・段落と矛盾する主張」・型3「文と文の関係の取り違え」で作り、「本文と真逆」「話題と無関係」はそれぞれ1セット最大1つ。v5.21から、各設問の誤答3つのうち2つ以上は本文と同じ向き（肯定か否定か、増加か減少か、良い話か悪い話か）の内容にし、根拠がない・対象がずれている・文と文の関係を取り違えている、のどれかで誤りにする。自己チェックに「この誤答は文の向きを見るだけで消去できないか」を入れ、消去できるものは真逆に数える（旧: 技法A「方向性の逆転」／技法B「部分的整合」。技法Aは真逆の誤答を量産していたため廃止し、技法Bは型1に統合）
  - 内容一致（v5.17）: 正解に本文と同じ5語以上の連続を含めない。誤答は主語・対象のすり替え／因果の逆転／別段落の混入／前半だけ正しい／本文にない情報の追加で作る。範囲や確信度を言い過ぎた誤答は語の一覧にあるかどうかに関係なく「極端化」に数え、「極端化」型は1セット1つまで、極端な語（`EXTREME_WORDS`）は誤答全体で2回まで（旧: 絶対語を含む選択肢は1問の4択につき1つまで）、「is what caused」型は1セット1回まで。控えめな表現（may/can/often等）は誤答にも使い、表現のトーンで正解が分からないようにする。v5.21から、正解は4択の中で一番長くも一番短くもならないようにし（旧: 単独最長にしない）、正解を詳しく書く場合は誤答にも同じくらいの情報量を持たせる
- パッセージの論説構成の質、パラフレーズの抽象度
- 語彙アノテーションの紛らわしい類義語ペア（confusingPairs）の妥当性
- discourse型の種類（v5.20）: contrast（対比）/ similarity（類似）/ concession（譲歩）/ escalation（〜以上のことをした・個人を超えて影響した）/ consequence（その結果どうなったか）の5種類を定義した。`/api/generate`が直近2回の空所補充で使った種類を`generation_log`から読み（`getRecentDiscourseTypes`。当日の記録は読まない）、それ以外の種類から、記事に最も自然に合うものをモデルに選ばせて`discourseType`に出力させる。除外の指示は読解の動的な文脈に渡す（静的な指示はキャッシュするため）。選んだ種類と除外した種類を`generation_log`の`discourseType`・`discourseTypesExcluded`に記録する。選んだ種類の論理が空所の前後の文で成り立つこと（何と何が対比・類似しているのかを特定できること）を自己チェックに入れている
- 選択肢・誤答のルールと解説の形式は、本体の読解生成プロンプトと設問単位の修正プロンプト（`buildReadingQuestionRepairPrompt`）で同じ定数（`CONTENT_CHOICE_RULES_BLOCK`・`FIB_CHOICE_RULES_BLOCK`等、v5.17）を共有する。修正プロンプトには、セット全体で数える上限のうち他の設問ですでに使った回数を差し引いた残り回数も渡す

機械的チェックのうち一部（語数バランス、正解最長、極端語、v5.2で追加した簡体字混入・冠詞排除・ラベルホワイトリスト、内容一致形式の本文語数）は警告ログのみでリトライには乗せず、設問単位の重大な違反（空所欠落・語プール逸脱等。語彙は個別リトライ）や、v5.5で追加した誤答精度チェック・v5.10でハードエラー化した解説の字数超過（v5.12で設問単位の軽量修正に変更）、35語超過チェック・タイトルチェック・v5.8で追加した空所補充の本文語数チェック（いずれも本文全体の再生成が必要）がリトライ対象になる。

修正と作り直しがすべて終わった後に残ったハードエラーは、2種類に分けて扱う（v5.19）。**構造の問題**（`collectReadingStructureErrors`の項目と、JSONの破損）は生成を失敗させる。**質の問題**（それ以外のリトライ対象。5語連続一致、絶対表現、誤答の型・`sourceSpan`、解説の字数、タイトルの語数、35語超過、空所補充の本文語数・段落数・空所の配置）は失敗にせず、`generation_log`の`readingQualityWarnings`に記録してその問題を配信する。本文全体の再生成の時間予算（`READING_RETRY_TIME_BUDGET_MS`、150秒）を超えた場合も同じで、再生成を省いて最終確認に進む。修正・再生成は生成開始から240秒（`READING_FINISH_DEADLINE_MS`）で打ち切り、ソフトタイムアウト（270秒）で手元の問題ごと失敗しないようにする。設問単位の修正は、5語連続一致なら一致した語句そのものをプロンプトに示し、修正のたびに指摘が直ったかを確かめて、直っていなければ前回の修正結果を土台にもう1回だけ修正する（合計2回まで）。直りきらない場合はエラーが最も少ない版を採用し、元の下書きより悪い候補や構造の壊れた候補では置き換えない。

## ルールバージョン

現在の生成ルール（語彙・読解の出題ロジック）は **v5.21**（プロンプトのみの変更。空所補充の誤答は、各設問の3つのうち2つ以上を本文と同じ向きの内容にし、根拠がない・対象がずれている・文と文の関係の取り違えで誤りにする。本文と逆向きの誤答は1セット1つまで。内容一致の正解は4択の中で一番長くも一番短くもならないようにする。見本とプロンプト内の例もこの基準に合わせた。修正の仕組みとチェックのコードは変更なし。旧: v5.20 空所補充のdiscourse型を5種類に分け、直近2回で使った種類以外から記事に合うものをモデルに選ばせる。escalation以外を選んだ日は"beyond" "confined" "solely"を選択肢で使わない。内容一致の誤答に断定語の判定を加え、極端化の超過と控えめな表現の配分の偏りを設問単位の修正の対象にした。空所の表記を「( N )」にそろえる。語彙は変更なし。旧: v5.19 修正・作り直しの後に残った読解のハードエラーを構造の問題と質の問題に分け、質の問題だけなら失敗にせず警告付きで配信するようにした。5語連続一致の修正プロンプトに一致した語句を示す。`generation_log`に失敗の原因を記録。旧: v5.18 `/api/generate`のcronを`?cron=true`に変え、当日分が保存済みなら作り直さないようにした。生成中の目印`generating:{日付}`で同じ日の生成を2本並行させない。`generation_log`・`failure_log`に生成のきっかけ`trigger`を追加。出題ロジック自体は変更なし。旧: v5.17 読解選択肢の作り方を本番の過去問に近づけた。空所補充は技法A「方向性の逆転」を廃止し、話の展開を問う空所・2文以上を根拠にする正解・新しい3つの誤答の型を指示。内容一致は極端な語・「極端化」型を1セット2つまでに、「is what caused」型を1セット1回までにし、控えめな表現を誤答にも使うよう指示。few-shot見本を書き直し、選択肢の偏りの機械チェック（警告のみ、`lib/readingChoiceChecks.ts`）と、5語一致チェックの正規化修正を追加。語彙は変更なし。旧: v5.16 `/api/generate`に失敗マーカー（`failed_attempt`、15分）による再生成抑制と、失敗イベントのKV記録（`failure_log`）を追加。`generateQuestions`に語彙・読解それぞれの初回生成所要時間を呼び出し元へ返す`timings`引数を追加（出題ロジック自体は変更なし）。旧: v5.15 語彙生成モデル`GENERATION_MODEL`のデフォルトを`claude-opus-5`に変更し、正解語露出チェックの誤検知（先頭5文字の部分一致）を語頭・語幹ベースの判定に修正。旧: v5.14 読解生成専用モデル`READING_MODEL`を追加しデフォルトを`claude-sonnet-5`に固定。Haiku 4.5統一後に不安定化した読解本文の語数エラーへの対処。語彙は`GENERATION_MODEL`＝Haiku 4.5のまま据え置き。加えて`/api/generate`に生成失敗時の過去分フォールバック（`isFallback`/`fallbackDate`）を追加し、当日分が無くエラーになるケースでもエラー画面ではなく前回分を表示できるようにした。旧: v5.13 空所補充の段落ごと空所配置を機械チェック化。`checkFillInBlankParagraphDistribution`を追加し、段落数3・各段落ちょうど1個の空所配置をハードエラー化してリトライ対象に接続。旧: v5.12 読解ハードエラーのリトライを設問単位の軽量修正に変更。本文全体の再生成（150〜260秒）1本のみだったリトライを、エラーメッセージから設問番号を特定できるものは該当設問1問だけを直す軽量修正（`repairReadingQuestions`、数秒程度）に置き換え、時間予算切れによる未リトライ・生成失敗を防止。旧: v5.11 読解explanationの簡素化。不正解の理由説明を廃止し、正解の根拠1文＋4択すべての日本語訳のみに絞った上で上限を450字→300字に短縮。旧: v5.10 品質改善5点セット。`ANNOTATION_MODEL`をSonnet 5に変更、語彙の正解語空所文法バグ修正、読解解説450字上限のリトライ実効化、正解語タイポ検知、解説の誤答参照順整列、簡体字誤検知修正。旧: v5.9 解説への日本語訳の追加。語彙は`explanation`末尾に`【例文和訳】`（例文全体の和訳）を生成し、`remapChoiceLetters`/`verifyChoiceLabelConsistency`が和訳セクションを触らないよう分割。読解は既存の`choiceTranslation`（4択すべての和訳）のプロンプト指示を省略禁止・直訳禁止で補強。旧: v5.8 空所補充形式の本文語数を本番相当の400〜450語（バッファ込み380〜470語）に是正。プロンプトの目標語数を修正した上で、`checkPassageWordCount`の空所補充判定を警告のみからリトライ対象に変更し、既存の読解リトライ機構（項目4・時間予算チェック含む）に接続。旧: v5.7 本番EIKEN Grade 1を再現した読解本文タイトルを追加。読解生成の同一呼び出しで`title`を出力させ、`checkTitleValid`（空文字でない・10語以内）を既存の読解リトライ機構に接続（空所補充形式にもこのチェックに限り拡張）。v5.5 読解の誤答生成に`ReadingChoiceDraft`型（`distractorType`/`sourceSpan`/`falseElement`）を導入し、誤答の精度（絶対表現の集中・本文根拠の欠落・型の単調さ・正解の本文丸写し）を機械チェックしてリトライ対象に追加。正解選択肢のパラフレーズ指示も強化。v5.2 出題済み語除外・CEFR C1〜C2制約・正解位置分散・誤答型の体系化・解説ラベル5種固定、v5.1.1 語彙固定グループ化、v5.1.3 アノテーション分離・35語超過エスカレーション）。記事取得パイプライン（`lib/rss.ts`）は別途 **v5.4**（3段階フォールバック: ジャンル固有RSS→AI生成→BBC固定。v5.4でジャンル固有フィードの重複を解消）。各バージョンでの変更点・解決した課題は [CHANGELOG.md](./CHANGELOG.md) を参照。週次の品質チェックは [docs/weekly-review-checklist.md](./docs/weekly-review-checklist.md) を参照。

## ローカル開発

```bash
npm install
npm run dev
```

[http://localhost:3000](http://localhost:3000) で起動する。`.env.local` に最低限 `ANTHROPIC_API_KEY` を設定すること（`KV_REST_API_URL` 未設定時は `.cache/` へのファイルキャッシュで動作する）。

```bash
npm run lint    # ESLint
npm run build   # 本番ビルド
npm run start   # ビルド済みアプリの起動
```

## デプロイ

`main` ブランチへの push でVercelが自動ビルド・デプロイする。環境変数（`ANTHROPIC_API_KEY` / `GENERATION_MODEL` / `READING_MODEL` / `ANNOTATION_MODEL` / `GOOGLE_TTS_API_KEY` / Vercel KV関連）はVercelプロジェクト設定側で管理する。

## ディレクトリ構成

```
app/
  page.tsx                     トップ画面（リーディング/ライティング選択）
  reading/                     今日の問題ページ（旧 app/page.tsx）
  history/                     問題履歴
  quiz/[date]/                 過去問再表示
  seidoku/[date]/               精読ノート
  flashcards/                  単語フラッシュカード
  writing/                     ライティング サブメニュー
  writing/essay/                週次エッセイ
  writing/daily/                 毎日の表現トレーニング
  writing/summary/               隔週要約
  api/
    generate/                  問題生成（語彙+読解）
    annotations/                解説・アノテーション生成
    pdf/seidoku/                 精読ノートPDF出力（pdfkit、現在未使用）
    pdf/writing/                 ライティング3機能のPDF出力（pdfkit、共通レイアウト）
    tts/                        音声合成
    writing/essay/, writing/daily/, writing/summary/  ライティング3機能のお題生成API（オンデマンド）
    writing/_storage.ts          ライティングのKV/.cache永続化・出題履歴による重複回避ヘルパー
    flashcards/, history/, quiz/[date]/  各機能のデータ取得API
lib/
  claude.ts                    リーディング（語彙+読解）の生成・バリデーション・アノテーションのコアロジック
  readingChoiceChecks.ts       読解選択肢の偏りの機械チェック（警告ログのみ、v5.17）と語の正規化
  wordbank.ts                  英検1級単熟語データ（品詞タグ付き）
  rss.ts                       ニュース記事取得（曜日別ジャンルローテーション）
  writingGenerate.ts            ライティング3機能の生成ロジック（lib/claude.tsとは独立）
  writingTypes.ts               ライティングの型定義・テーマカテゴリ
  writingExpressions.ts          毎日の表現トレーニング用の構文/語彙ストック
  pdfKit.ts                     pdfkitの共通ヘルパー（フォント登録・罫線・A4定数等。seidoku/writing両PDFで共用）
samples/
  fable5-v5/                   few-shot見本データ
  regression-v5_1/              モデル切替時の回帰確認用サンプル
```
