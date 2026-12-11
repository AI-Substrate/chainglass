'use client';

/**
 * ScratchFieldView — inline React NodeView for `scratchField` TipTap atom nodes.
 *
 * Renders compact inline controls that fit naturally mid-sentence:
 * - `check`: inline checkbox (`:check[ ]` / `:check[x]`)
 * - `choice`:
 *   - 2 options (none of which is `other`): compact segmented toggle buttons
 *   - 3+ options (or includes `other`): compact inline `<select>`, plus an
 *     inline free-text `<input>` when `"other"` is listed and selected (or when
 *     an existing custom value is not in the predefined options list)
 * - `input`: compact single-line inline text `<input>` with optional placeholder
 *
 * Every user interaction updates the node's `value` attr via `updateAttributes`,
 * producing a ProseMirror doc change that triggers TipTap's `onUpdate` and the
 * scratchpad's existing debounced autosave.
 */

import { NodeViewWrapper, type ReactNodeViewProps } from '@tiptap/react';
import { type ChangeEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react';

import type { ScratchFieldKind } from '../lib/scratch-field';

const OTHER_OPTION_KEY = 'other';

function findOtherOption(options: string[]): string | null {
  return options.find((opt) => opt.toLowerCase() === OTHER_OPTION_KEY) ?? null;
}

function isPredefinedOption(options: string[], value: string, otherLabel: string | null): boolean {
  if (!value) return false;
  if (otherLabel && value === otherLabel) return false;
  return options.includes(value);
}

/**
 * Prevents ProseMirror from intercepting keystrokes (e.g. Backspace/Enter/Arrow)
 * while typing inside an inline input control.
 */
function stopEditorKeyPropagation(event: KeyboardEvent<HTMLInputElement>): void {
  event.stopPropagation();
  if (event.key === 'Enter') {
    event.preventDefault();
    event.currentTarget.blur();
  }
}

export function ScratchFieldView({ node, updateAttributes, editor }: ReactNodeViewProps) {
  const kind = (node.attrs.kind as ScratchFieldKind | undefined) ?? 'input';
  const value = typeof node.attrs.value === 'string' ? node.attrs.value : '';
  const options = Array.isArray(node.attrs.options)
    ? node.attrs.options.filter((o: unknown): o is string => typeof o === 'string')
    : [];
  const placeholder = typeof node.attrs.placeholder === 'string' ? node.attrs.placeholder : '';
  const disabled = !editor.isEditable;

  const otherLabel = kind === 'choice' ? findOtherOption(options) : null;
  const hasCustomOtherValue =
    kind === 'choice' &&
    otherLabel !== null &&
    value.length > 0 &&
    !isPredefinedOption(options, value, otherLabel);

  // Track when the user explicitly chose "other" even while the custom text is still empty.
  const [otherSelected, setOtherSelected] = useState<boolean>(hasCustomOtherValue);
  const otherInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (hasCustomOtherValue) {
      setOtherSelected(true);
    } else if (isPredefinedOption(options, value, otherLabel)) {
      setOtherSelected(false);
    }
  }, [hasCustomOtherValue, options, value, otherLabel]);

  if (kind === 'check') {
    const checked = value === 'x' || value === 'X';
    return (
      <NodeViewWrapper
        as="span"
        className="md-scratch-field md-scratch-field-check"
        data-testid="scratch-field-check"
        data-kind="check"
        contentEditable={false}
      >
        <input
          type="checkbox"
          className="md-scratch-field-checkbox"
          checked={checked}
          disabled={disabled}
          aria-label="Inline checkbox"
          onChange={(event: ChangeEvent<HTMLInputElement>) => {
            updateAttributes({ value: event.target.checked ? 'x' : ' ' });
          }}
        />
      </NodeViewWrapper>
    );
  }

  if (kind === 'choice') {
    // 2-option segmented toggle when there are exactly 2 options and neither is "other".
    if (options.length === 2 && otherLabel === null) {
      return (
        <NodeViewWrapper
          as="span"
          className="md-scratch-field"
          data-testid="scratch-field-choice-segmented"
          data-kind="choice"
          contentEditable={false}
        >
          <fieldset className="md-scratch-field-segmented" aria-label="Inline choice">
            {options.map((option) => {
              const active = value === option;
              return (
                <button
                  key={option}
                  type="button"
                  disabled={disabled}
                  aria-pressed={active}
                  data-option={option}
                  className={
                    active
                      ? 'md-scratch-field-seg-btn md-scratch-field-seg-btn-active'
                      : 'md-scratch-field-seg-btn'
                  }
                  onClick={() => {
                    // Clicking the active option again clears it back to unanswered;
                    // clicking the other option selects it.
                    updateAttributes({ value: active ? '' : option });
                  }}
                >
                  {option}
                </button>
              );
            })}
          </fieldset>
        </NodeViewWrapper>
      );
    }

    const showOtherInput = otherLabel !== null && (otherSelected || hasCustomOtherValue);
    const selectValue = showOtherInput && otherLabel ? otherLabel : value;

    return (
      <NodeViewWrapper
        as="span"
        className="md-scratch-field md-scratch-field-choice"
        data-testid="scratch-field-choice"
        data-kind="choice"
        contentEditable={false}
      >
        <select
          className="md-scratch-field-select"
          value={selectValue}
          disabled={disabled}
          aria-label="Inline choice"
          onChange={(event: ChangeEvent<HTMLSelectElement>) => {
            const next = event.target.value;
            if (otherLabel !== null && next === otherLabel) {
              setOtherSelected(true);
              // Clear previous predefined value so user can type custom answer.
              if (isPredefinedOption(options, value, otherLabel)) {
                updateAttributes({ value: '' });
              }
              queueMicrotask(() => otherInputRef.current?.focus());
              return;
            }
            setOtherSelected(false);
            updateAttributes({ value: next });
          }}
        >
          <option value="">—</option>
          {options.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
        {showOtherInput ? (
          <input
            ref={otherInputRef}
            type="text"
            className="md-scratch-field-input md-scratch-field-other-input"
            data-testid="scratch-field-choice-other-input"
            aria-label="Custom choice answer"
            placeholder="Specify…"
            disabled={disabled}
            value={isPredefinedOption(options, value, otherLabel) ? '' : value}
            size={Math.max(8, Math.min(32, value.length + 2))}
            onKeyDown={stopEditorKeyPropagation}
            onChange={(event: ChangeEvent<HTMLInputElement>) => {
              updateAttributes({ value: event.target.value.replace(/\r?\n/g, ' ') });
            }}
          />
        ) : null}
      </NodeViewWrapper>
    );
  }

  // kind === 'input'
  const inputSize = Math.max(8, Math.min(40, Math.max(value.length, placeholder.length) + 2));
  return (
    <NodeViewWrapper
      as="span"
      className="md-scratch-field md-scratch-field-input-wrap"
      data-testid="scratch-field-input"
      data-kind="input"
      contentEditable={false}
    >
      <input
        type="text"
        className="md-scratch-field-input"
        aria-label={placeholder || 'Inline text answer'}
        placeholder={placeholder}
        disabled={disabled}
        value={value}
        size={inputSize}
        onKeyDown={stopEditorKeyPropagation}
        onChange={(event: ChangeEvent<HTMLInputElement>) => {
          updateAttributes({ value: event.target.value.replace(/\r?\n/g, ' ') });
        }}
      />
    </NodeViewWrapper>
  );
}
