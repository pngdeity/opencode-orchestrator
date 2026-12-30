export type Color = { readonly toString: () => string } | string;

export type Token = { readonly toString: () => string };

export type ThemeTokens = {
  text?: {
    base?: Token;
    muted?: Token;
    subtle?: Token;
    feedback?: {
      success?: { base?: Token };
      warning?: { base?: Token };
      error?: { base?: Token };
      info?: { base?: Token };
    };
  };
};

export type Role = "text" | "muted" | "subtle" | "ok" | "warn" | "bad" | "info";

export function roleColor(theme: ThemeTokens | undefined, role: Role): Color | undefined {
  const text = theme?.text;
  switch (role) {
    case "text":
      return text?.base;
    case "muted":
      return text?.muted;
    case "subtle":
      return text?.subtle;
    case "ok":
      return text?.feedback?.success?.base;
    case "warn":
      return text?.feedback?.warning?.base;
    case "bad":
      return text?.feedback?.error?.base;
    case "info":
      return text?.feedback?.info?.base;
  }
}
