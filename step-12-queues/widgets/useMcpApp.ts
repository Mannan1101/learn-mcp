import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { useEffect, useRef, useState } from "react";

export interface ToolResultPayload {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function applyTheme(ctx: McpUiHostContext | undefined): "light" | "dark" {
  const theme = ctx?.theme === "dark" ? "dark" : "light";
  document.documentElement.classList.toggle("dark", theme === "dark");
  document.documentElement.style.colorScheme = theme;
  try {
    applyDocumentTheme(theme);
    if (ctx?.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
    if (ctx?.styles?.css?.fonts) {
      applyHostFonts(ctx.styles.css.fonts);
    }
  } catch {
    // Safe fallback when running inside minimal preview hosts.
  }
  return theme;
}

export function extractResultData<T>(result: ToolResultPayload | null): T | null {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as T;
  }
  const firstText = result.content?.[0]?.text;
  if (typeof firstText === "string") {
    try {
      return JSON.parse(firstText) as T;
    } catch {
      return null;
    }
  }
  return null;
}

export function useMcpApp<TData>(widgetName: string) {
  const appRef = useRef<App | null>(null);
  const [data, setData] = useState<TData | null>(null);
  const [toolInput, setToolInput] = useState<Record<string, unknown> | null>(null);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    const app = new App(
      { name: widgetName, version: "0.1.0" },
      {},
      { autoResize: true }
    );
    appRef.current = app;

    app.ontoolinput = (params) => {
      if (params?.arguments && typeof params.arguments === "object") {
        setToolInput(params.arguments as Record<string, unknown>);
      }
    };

    app.ontoolresult = (result) => {
      const parsed = extractResultData<TData>(result as ToolResultPayload);
      if (parsed) {
        setData(parsed);
      }
    };

    app.onhostcontextchanged = (nextCtx) => {
      setTheme(applyTheme(nextCtx));
    };

    app
      .connect()
      .then(() => {
        setConnected(true);
        setTheme(applyTheme(app.getHostContext()));
      })
      .catch(() => {
        setConnected(false);
      });

    return () => {
      appRef.current = null;
    };
  }, [widgetName]);

  return {
    app: appRef.current,
    data,
    setData,
    toolInput,
    theme,
    connected,
  };
}
