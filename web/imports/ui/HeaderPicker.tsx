import React from "react";

type HeaderOption = { value: string; text: string; isDefault?: boolean; shortcut?: string; disabled?: boolean };

const styledOptions = typeof CSS !== "undefined" &&
  CSS.supports("appearance", "base-select") && CSS.supports("selector(::picker(select))");

export function HeaderPicker({ label, value, options, onChange, disabled, placeholder = label, className, loading }: {
  label: string;
  value: string;
  options: HeaderOption[];
  onChange: (value: string) => void;
  disabled: boolean;
  placeholder?: string;
  className?: string;
  loading?: boolean;
}) {
  const selected = options.find(option => option.value === value);
  const text = selected?.text ?? placeholder;
  return <span className={className ? `turn-picker ${className}` : "turn-picker"}>
    <select aria-label={label} aria-busy={loading || undefined} title={text} value={selected?.value ?? ""} disabled={disabled}
      onChange={event => onChange(event.target.value)}>
      {!selected && <option value="" disabled hidden={options.length > 0}>{placeholder}</option>}
      {options.map(option => {
        const caption = [option.text, option.isDefault && "Default", option.shortcut].filter(Boolean).join(" · ");
        return <option key={option.value} value={option.value} disabled={option.disabled} aria-label={caption}>
          {styledOptions ? <>
            <span className="turn-option-main">
              <span>{option.text}</span>
              {option.shortcut && <small className="turn-option-shortcut">{option.shortcut}</small>}
            </span>
            {option.isDefault && <small className="turn-option-default">Default</small>}
          </> : caption}
        </option>;
      })}
    </select>
    <span className="turn-picker-value" aria-hidden="true"><span>{text}</span>{loading && <i className="part-spinner" />}</span>
  </span>;
}
