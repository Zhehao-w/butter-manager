import { useState } from 'react';
import builtins from '../src-tauri/src/folder_tag_keywords.json';
import { TagInput } from './LibraryOrganization';
import { tagKey, tagTone } from './tags';
import { CardTitle, Icon } from './ui';

const builtinKeys = builtins.flat().map(tagKey);
const separators = /[\s+＋_,，、&＆;；·\-]+/u;

export function mergeKeywords(words: string[], input: string) {
  if (!input.trim()) return { words, error: '' };
  const seen = new Set([...builtinKeys, ...words.map(tagKey)]);
  const next = [...words];
  for (const word of input.split(separators).filter(Boolean)) {
    if (Array.from(word).length > 40 || /[\[\]【】()（）{}［］]/u.test(word))
      return { words, error: '每个关键词最多 40 个字符，不能包含括号。' };
    const key = tagKey(word);
    if (!seen.has(key)) {
      seen.add(key);
      next.push(word);
    }
  }
  return { words: next, error: '' };
}

export function KeywordSettings({
  words,
  input,
  pending,
  onInput,
  onChange,
  disabled,
}: {
  words: string[];
  input: string;
  pending: ReturnType<typeof mergeKeywords>;
  onInput: (text: string) => void;
  onChange: (words: string[]) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const canAdd = pending.words.length > words.length;
  return (
    <section className="panel keyword-settings" aria-label="自动标签">
      <div className="settings-about-heading">
        <CardTitle
          icon="tag"
          iconSize={22}
          description="从游戏文件夹名提取标签，保存后在下次扫描或导入时生效。"
        >
          自动标签
        </CardTitle>
        <button
          type="button"
          className="keyword-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          内置词库 <span>{builtins.length}</span>
          <Icon name="next" size={14} />
        </button>
      </div>
      {open && (
        <div className="tag-editor-options keyword-builtins" role="group" aria-label="内置关键词">
          {builtins.map(([name, ...aliases]) => (
            <span
              className="game-tag"
              key={name}
              data-tone={tagTone(name, {})}
              title={[name, ...aliases].join(' · ')}
            >
              {name}
            </span>
          ))}
        </div>
      )}
      <fieldset disabled={disabled}>
        <legend>
          自定义词库 <span className="muted">{words.length}</span>
        </legend>
        {!!words.length && (
          <div className="tag-editor-selected">
            {words.map((word) => (
              <button
                type="button"
                className="game-tag"
                key={word}
                title={`移除关键词 ${word}`}
                aria-label={`移除关键词 ${word}`}
                onClick={() => onChange(words.filter((name) => name !== word))}
              >
                <span>{word}</span>
                <Icon name="close" size={12} />
              </button>
            ))}
          </div>
        )}
        <TagInput
          aria-label="自定义关键词"
          placeholder="例如 全语音、Live2D、完整版"
          value={input}
          onChange={(e) => onInput(e.target.value)}
          canAdd={canAdd}
          onAdd={() => {
            onChange(pending.words);
            onInput('');
          }}
          onPaste={(e) => {
            const text = e.clipboardData.getData('text');
            if (!separators.test(text)) return;
            e.preventDefault();
            const batch = [input, text].join(' ').trim().replaceAll(/\s+/gu, ' ');
            const merged = mergeKeywords(words, batch);
            if (merged.error || merged.words.length === words.length) onInput(batch);
            else {
              onChange(merged.words);
              onInput('');
            }
          }}
        />
        {pending.error ? (
          <span role="alert" className="error">
            {pending.error}
          </span>
        ) : (
          <span className="muted">
            {input.trim() && !canAdd
              ? '没有新关键词，已自动忽略重复项。'
              : '按 Enter 添加，可用空格、逗号或换行批量粘贴。移除关键词会保留已有标签。'}
          </span>
        )}
      </fieldset>
    </section>
  );
}
