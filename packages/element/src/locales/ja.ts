/**
 * Japanese UI dictionary for the standard timeline.
 *
 * Pass it explicitly: `dictionary: ja`. `locale: 'ja-JP'` only changes date
 * formatting; the library never guesses a dictionary from the locale.
 *
 * Importing this module has no side effects.
 */

import type { MessageKey } from '../i18n.js';
import type { TimelineDictionary } from '../contract.js';

export const ja: Readonly<Record<MessageKey, string>> & TimelineDictionary =
  Object.freeze({
    'timeline.label': '履歴',
    'timeline.refresh': '更新',
    'timeline.filterLabel': '種別',
    'timeline.filterAll': 'すべての種別',
    'timeline.filterHint': '読み込み済みの履歴にある種別です。',
    'timeline.loadOlder': 'さらに古い履歴を表示',
    'timeline.latest': '最新を表示',
    'timeline.endOfHistory': 'この表示範囲に、さらに古い履歴はありません。',
    'timeline.status.unconfigured': '表示するには provider と context を設定してください。',
    'timeline.status.loading': '履歴を読み込んでいます。',
    'timeline.status.loadingMore': 'さらに古い履歴を読み込んでいます。',
    'timeline.status.refreshing': '履歴を更新しています。',
    'timeline.status.count': '{count} 件を新しい順に表示しています。',
    'timeline.status.countOne': '1 件を新しい順に表示しています。',
    'timeline.status.filtered': '{filter} で絞り込んでいます。',
    'timeline.status.olderRange': '古い範囲を表示しています。',
    'timeline.status.retention': '表示上限に達しました。さらに古い履歴を続けて表示できます。',
    'timeline.status.stale': '更新できませんでした。前に読み込んだ履歴を表示しています。',
    'timeline.status.autoFollowStopped': 'さらに古い履歴がある可能性があります。',
    'timeline.status.empty': '表示する履歴はありません。',
    'timeline.status.emptyFiltered': '選択した種別に一致する履歴はありません。',
    'timeline.status.error': '履歴を読み込めませんでした。{message}',
    'timeline.status.contractViolation': '履歴の応答が契約を満たしていません（{code}）。',
    'timeline.status.cursorExpired': '続きの有効期限が切れました。最新の履歴を読み直してください。',
    'timeline.entry.recorded': '記録日時',
    'timeline.entry.occurredLabel': '発生日時',
    'timeline.entry.details': '詳細を表示',
    'timeline.body.showMore': '全文を表示',
    'timeline.body.showLess': '折りたたむ',
    'timeline.entry.initiatedBy': '{name} 経由',
    'timeline.entry.audience.participants': '関係者向け',
    'timeline.entry.audience.internal': '内部メモ',
    'timeline.entry.restricted.redacted': '内容は非表示です',
    'timeline.entry.restricted.deleted': 'この項目は削除されました',
    'timeline.change.before': '変更前',
    'timeline.change.after': '変更後',
    'timeline.value.null': 'null 値',
    'timeline.value.empty': '空文字',
    'timeline.value.absent': '未設定',
    'timeline.value.redacted': '非表示',
    'timeline.empty.title': 'まだ履歴はありません',
  });
