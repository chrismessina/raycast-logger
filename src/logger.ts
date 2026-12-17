import { getPreferenceValues } from "@raycast/api";
import {
  redactName,
  redactString,
  sanitizeArgs,
  WITHHELD,
  type RedactionLevel,
  type RedactionOptions,
} from "./redaction";

/** A public Logger method, or `time()`'s returned function: where a caller enters the logger. */
type EntryPoint = (...args: never[]) => unknown;

/**
 * ANSI color codes for terminal output (zero dependencies)
 */
const colors = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  // Foreground colors
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
} as const;

/**
 * Minimum preferences interface required for the logger
 */
export interface LoggerPreferences {
  verboseLogging?: boolean;
  /**
   * User-controlled strict redaction (1.5.0). When true, email addresses and
   * every URL query string and fragment are masked in addition to the standard
   * rules. Read per call,
   * so it affects only lines written after it is enabled — the user turns it
   * on, reproduces, then shares the new lines. Overrides the extension's configured
   * `enableRedaction`, including `false`. Off by default; declare it as a
   * checkbox preference in the extension manifest to expose it.
   */
  strictRedaction?: boolean;
}

/**
 * Configuration options for the Logger
 */
export interface LoggerConfig {
  /**
   * Custom function to check if verbose logging is enabled
   * If not provided, will use getPreferenceValues<LoggerPreferences>()
   */
  isVerboseEnabled?: () => boolean;

  /**
   * Prefix to add to all log messages
   */
  prefix?: string;

  /**
   * Automatic redaction of sensitive data.
   *
   * - `true` / `"standard"` — the default rules.
   * - `"strict"` — standard plus email addresses and every URL query string and
   *   fragment masked.
   * - `false` — off.
   *
   * The `strictRedaction` user preference, when true, raises the effective
   * level to `"strict"` regardless of this value.
   * @default true
   */
  enableRedaction?: boolean | RedactionLevel;

  /**
   * Whether to include timestamps in log messages
   * @default false
   */
  showTimestamp?: boolean;

  /**
   * Whether to include file/line context in log messages (LLM-friendly)
   * When enabled, logs include the calling location for easier debugging.
   * @default false
   */
  showContext?: boolean;

  /**
   * Whether to colorize log output using ANSI codes
   * @default true
   */
  colorize?: boolean;
}

/**
 * Logger utility that respects verbose logging preferences and automatically
 * redacts sensitive information from logs.
 *
 * @example
 * ```typescript
 * import { logger } from "@chrismessina/raycast-logger";
 *
 * // Basic usage (uses extension preferences)
 * logger.log("Processing request", { userId: 123 });
 * logger.error("Failed to authenticate", error);
 * logger.warn("Rate limit approaching");
 * ```
 *
 * @example
 * ```typescript
 * // Custom configuration
 * import { Logger } from "@chrismessina/raycast-logger";
 *
 * const customLogger = new Logger({
 *   prefix: "[MyExtension]",
 *   isVerboseEnabled: () => true, // Always log
 *   enableRedaction: true
 * });
 * ```
 */
export class Logger {
  private static instance: Logger;
  private config: Required<LoggerConfig>;

  constructor(config: LoggerConfig = {}) {
    this.config = {
      // Bound explicitly: the callback is invoked as `this.config.isVerboseEnabled()`,
      // so an unbound method reference would see the config object as `this`.
      isVerboseEnabled: config.isVerboseEnabled || (() => this.defaultVerboseCheck()),
      prefix: config.prefix || "",
      enableRedaction: config.enableRedaction ?? true,
      showTimestamp: config.showTimestamp ?? false,
      showContext: config.showContext ?? false,
      colorize: config.colorize ?? true,
    };
  }

  /**
   * Default method to check if verbose logging is enabled
   * Reads from Raycast extension preferences
   */
  private defaultVerboseCheck(): boolean {
    try {
      const preferences = getPreferenceValues<LoggerPreferences>();
      return preferences.verboseLogging || false;
    } catch (error) {
      // If preferences can't be read, default to not logging
      console.error(
        "[Logger] Failed to read preferences for verbose logging:",
        ...sanitizeArgs([error], this.configuredRedaction() || undefined),
      );
      return false;
    }
  }

  /**
   * Treat a failing custom preference callback like an unavailable Raycast
   * preference: report it safely and suppress verbose output rather than
   * letting diagnostic logging crash the caller.
   */
  private isVerboseEnabled(): boolean {
    try {
      return this.config.isVerboseEnabled();
    } catch (error) {
      // The author's callback failed, not the preference read, so the user's
      // strict preference still applies here.
      console.error(
        "[Logger] Failed to determine verbose logging state:",
        ...sanitizeArgs([error], this.effectiveRedaction() || undefined),
      );
      return false;
    }
  }

  /**
   * Get the singleton instance of the logger with default configuration
   */
  public static getInstance(): Logger {
    if (!Logger.instance) {
      Logger.instance = new Logger();
    }
    return Logger.instance;
  }

  /**
   * Apply color codes to text if colorization is enabled
   */
  private colorize(text: string, ...codes: string[]): string {
    if (!this.config.colorize) return text;
    return `${codes.join("")}${text}${colors.reset}`;
  }

  /**
   * Extract calling context from stack trace (file:line)
   * Useful for LLMs to understand where logs originate.
   * @param entry The public method the caller invoked. The trace starts at
   *   its caller, however deep the logger's own call chain is.
   */
  private getCallerContext(entry: EntryPoint): string | null {
    const holder: { stack?: string } = {};
    Error.captureStackTrace(holder, entry);
    if (!holder.stack) return null;

    const lines = holder.stack.split("\n");
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes("node_modules")) continue;

      // Extract file:line from stack frame
      // Matches patterns like "at foo (/path/file.ts:10:5)" or "at /path/file.ts:10:5"
      const match = line.match(/\(([^)]+):(\d+):\d+\)|at\s+([^:]+):(\d+):\d+/);
      if (match) {
        const file = match[1] || match[3];
        const lineNum = match[2] || match[4];
        // Get just the filename, not full path
        const fileName = file.split("/").pop() || file;
        return `${fileName}:${lineNum}`;
      }
    }
    return null;
  }

  /** The level set in config, with `true` normalized to `"standard"`. */
  private configuredRedaction(): RedactionOptions | false {
    const configured = this.config.enableRedaction;
    if (configured === false) return false;
    return { level: configured === true ? "standard" : configured };
  }

  /**
   * The level in force for THIS call: the `strictRedaction` user preference
   * raises it to strict — over `"standard"` and over a configured `false`,
   * because the user's floor beats the author's convenience. Resolved once per
   * log call and passed to every redaction site, never stored, so two loggers
   * at different levels cannot interfere and a preference flipped mid-session
   * takes effect on the next call of every logger, children included.
   *
   * If the preference cannot be read this falls back to the configured value,
   * which can be `false`. That is a fallback to the author's policy, not
   * fail-closed. Nothing is logged here: the preference read is the thing
   * that failed, and `defaultVerboseCheck` already reports that.
   */
  private effectiveRedaction(): RedactionOptions | false {
    const configured = this.configuredRedaction();
    if (configured && configured.level === "strict") return configured;
    try {
      if (getPreferenceValues<LoggerPreferences>().strictRedaction === true) return { level: "strict" };
    } catch {
      // Fall through to the configured level.
    }
    return configured;
  }

  /** Redact a runtime string that reaches the console outside `processLogData`. */
  private safeText(text: string, redaction: RedactionOptions | false): string {
    return redaction ? redactString(text, redaction) : text;
  }

  /**
   * Format a message with optional timestamp, context, and prefix
   */
  private formatMessage(
    message: string,
    levelColor: string | undefined,
    redaction: RedactionOptions | false,
    entry: EntryPoint,
  ): string {
    const parts: string[] = [];

    if (this.config.showTimestamp) {
      const timestamp = `[${new Date().toISOString()}]`;
      parts.push(this.colorize(timestamp, colors.gray));
    }

    if (this.config.showContext) {
      const context = this.getCallerContext(entry);
      if (context) {
        // A file name, so the encoded-secret rule does not apply to it.
        const safeContext = redaction ? redactName(context, redaction) : context;
        parts.push(this.colorize(`[${safeContext}]`, colors.dim));
      }
    }

    if (this.config.prefix) {
      // The prefix is redacted despite being developer-authored: it is a public
      // runtime input, and an interpolated one (`[Account ${email}]`,
      // `[token: ${t}]`) otherwise printed verbatim while the message beside it
      // was masked. This was originally left raw because a long camelCase
      // prefix like "[ProductHuntFrontpage]" tripped the old base64 heuristic
      // and became "[***]"; that heuristic now requires a digit, `+`, `/`, or
      // padding signal, so ordinary prefixes pass through untouched.
      parts.push(this.colorize(this.safeText(this.config.prefix, redaction), colors.magenta));
    }

    // Apply level color to the message if provided
    if (levelColor) {
      parts.push(this.colorize(message, levelColor));
    } else {
      parts.push(message);
    }

    return parts.join(" ");
  }

  /**
   * Process message and arguments for logging
   *
   * The raw message is redacted first, THEN formatted.
   */
  private processLogData(
    entry: EntryPoint,
    message: string,
    args: unknown[],
    levelColor?: string,
    redaction: RedactionOptions | false = this.effectiveRedaction(),
  ): [string, unknown[]] {
    if (!redaction) {
      return [this.formatMessage(message, levelColor, false, entry), args];
    }

    return [
      this.formatMessage(redactString(message, redaction), levelColor, redaction, entry),
      sanitizeArgs(args, redaction),
    ];
  }

  /**
   * Log a message if verbose logging is enabled
   * @param message The message to log
   * @param args Additional arguments to log
   *
   * @example
   * ```typescript
   * logger.log("User logged in", { userId: 123, password: "hunter2" });
   * // Output (if verbose enabled): User logged in { userId: 123, password: "***" }
   * ```
   */
  public log(message: string, ...args: unknown[]): void {
    this.logFrom(Logger.prototype.log, message, args);
  }

  private logFrom(entry: EntryPoint, message: string, args: unknown[]): void {
    if (this.isVerboseEnabled()) {
      const [processedMessage, processedArgs] = this.processLogData(entry, message, args, colors.cyan);
      console.log(processedMessage, ...processedArgs);
    }
  }

  /**
   * Log an error message (emitted regardless of the verbose setting)
   * @param message The error message to log
   * @param args Additional arguments to log
   *
   * @example
   * ```typescript
   * logger.error("Authentication failed", { password: "secret123" });
   * // Output: [ERROR] Authentication failed { password: "***" }
   * ```
   */
  public error(message: string, ...args: unknown[]): void {
    const label = this.colorize("[ERROR]", colors.red, colors.bold);
    const [processedMessage, processedArgs] = this.processLogData(Logger.prototype.error, message, args, colors.red);
    console.error(label, processedMessage, ...processedArgs);
  }

  /**
   * Log a warning message (emitted regardless of the verbose setting)
   * @param message The warning message to log
   * @param args Additional arguments to log
   *
   * @example
   * ```typescript
   * logger.warn("API rate limit approaching", { remaining: 10 });
   * // Output: [WARN] API rate limit approaching { remaining: 10 }
   * ```
   */
  public warn(message: string, ...args: unknown[]): void {
    const label = this.colorize("[WARN]", colors.yellow, colors.bold);
    const [processedMessage, processedArgs] = this.processLogData(Logger.prototype.warn, message, args, colors.yellow);
    console.warn(label, processedMessage, ...processedArgs);
  }

  /**
   * Log an informational message (emitted regardless of the verbose setting)
   * Use for important operational messages that aren't warnings or errors.
   * @param message The info message to log
   * @param args Additional arguments to log
   *
   * @example
   * ```typescript
   * logger.info("Server started", { port: 3000 });
   * // Output: [INFO] Server started { port: 3000 }
   * ```
   */
  public info(message: string, ...args: unknown[]): void {
    const label = this.colorize("[INFO]", colors.blue, colors.bold);
    const [processedMessage, processedArgs] = this.processLogData(Logger.prototype.info, message, args, colors.blue);
    console.info(label, processedMessage, ...processedArgs);
  }

  /**
   * Log a debug message (only shown if verbose logging is enabled)
   * Use for detailed diagnostic information during development.
   * @param message The debug message to log
   * @param args Additional arguments to log
   *
   * @example
   * ```typescript
   * logger.debug("Cache lookup", { cacheKey: "user:123", hit: true });
   * // Output (if verbose): [DEBUG] Cache lookup { cacheKey: "user:123", hit: true }
   * ```
   */
  public debug(message: string, ...args: unknown[]): void {
    if (this.isVerboseEnabled()) {
      const label = this.colorize("[DEBUG]", colors.gray);
      const [processedMessage, processedArgs] = this.processLogData(Logger.prototype.debug, message, args, colors.gray);
      console.debug(label, processedMessage, ...processedArgs);
    }
  }

  /**
   * Start a timer for measuring operation duration
   * Returns a function that, when called, logs the elapsed time.
   * Timer logs respect verbose setting.
   * @param label Label for the timed operation
   * @returns Function to call when operation completes
   *
   * @example
   * ```typescript
   * const done = logger.time("API request");
   * await fetchData();
   * done(); // Output (if verbose): API request completed in 150.23ms
   *
   * // With additional context
   * const done = logger.time("Database query");
   * const results = await db.query(...);
   * done({ rows: results.length }); // Output: Database query completed in 45.00ms { rows: 100 }
   * ```
   */
  public time(label: string): (meta?: Record<string, unknown>) => void {
    const start = performance.now();
    const done = (meta?: Record<string, unknown>) => {
      const duration = performance.now() - start;
      const message = `${label} completed in ${duration.toFixed(2)}ms`;
      this.logFrom(done, message, meta ? [meta] : []);
    };
    return done;
  }

  /**
   * Log a numbered step in a sequence (LLM-friendly)
   * Helps LLMs understand execution flow by providing clear step markers.
   * @param step Step number or identifier
   * @param description What this step does
   * @param data Optional data relevant to this step
   *
   * @example
   * ```typescript
   * logger.step(1, "Fetching user data", { userId: 123 });
   * logger.step(2, "Validating permissions");
   * logger.step(3, "Updating database", { table: "users" });
   * // Output:
   * // [Step 1] Fetching user data { userId: 123 }
   * // [Step 2] Validating permissions
   * // [Step 3] Updating database { table: "users" }
   * ```
   */
  public step(step: number | string, description: string, data?: Record<string, unknown>): void {
    if (!this.isVerboseEnabled()) return;

    // The step identifier is caller-supplied and reaches the console outside
    // processLogData, so it needs the same redaction as the description.
    const redaction = this.effectiveRedaction();
    const label = this.colorize(`[Step ${this.safeText(String(step), redaction)}]`, colors.cyan, colors.bold);
    const [processedMessage, processedArgs] = this.processLogData(
      Logger.prototype.step,
      description,
      data ? [data] : [],
      undefined,
      redaction,
    );
    console.log(label, processedMessage, ...processedArgs);
  }

  /**
   * Log detailed object inspection (LLM-friendly)
   * Outputs a formatted, multi-line representation of an object.
   * Useful for debugging complex data structures.
   * @param label Label for the inspected value
   * @param value Value to inspect
   *
   * @example
   * ```typescript
   * logger.inspect("API Response", response);
   * // Output (if verbose):
   * // === API Response ===
   * // {
   * //   "status": 200,
   * //   "data": { ... }
   * // }
   * // === End API Response ===
   * ```
   */
  public inspect(label: string, value: unknown): void {
    if (!this.isVerboseEnabled()) return;

    const redaction = this.effectiveRedaction();
    const safeLabel = this.safeText(label, redaction);
    const separator = "=".repeat(Math.max(0, 40 - safeLabel.length - 2));
    const header = this.colorize(`=== ${safeLabel} ${separator}`, colors.magenta, colors.bold);
    const footer = this.colorize(
      `=== End ${safeLabel} ${"=".repeat(Math.max(0, 36 - safeLabel.length))}`,
      colors.magenta,
    );

    let formatted: string;
    try {
      if (redaction) {
        const sanitized = sanitizeArgs([value], redaction)[0];
        formatted = typeof sanitized === "string" ? sanitized : JSON.stringify(sanitized, null, 2);
      } else {
        formatted = JSON.stringify(value, null, 2);
      }
    } catch {
      formatted = redaction ? WITHHELD : String(value);
    }

    console.log(this.formatMessage(header, undefined, redaction, Logger.prototype.inspect));
    console.log(formatted);
    console.log(footer);
  }

  /**
   * Create a child logger with a custom prefix
   * @param prefix Prefix to add to all messages from this logger
   * @returns New Logger instance with the specified prefix
   *
   * @example
   * ```typescript
   * const authLogger = logger.child("[Auth]");
   * authLogger.log("Login attempt"); // Output: [Auth] Login attempt
   * ```
   */
  public child(prefix: string): Logger {
    const childPrefix = this.config.prefix ? `${this.config.prefix} ${prefix}` : prefix;
    return new Logger({
      ...this.config,
      prefix: childPrefix,
    });
  }
}

/**
 * Default singleton logger instance for convenient use
 * Uses extension preferences to determine verbose logging
 *
 * @example
 * ```typescript
 * import { logger } from "@chrismessina/raycast-logger";
 *
 * logger.log("Emitted only when verbose logging is enabled");
 * logger.error("Emitted regardless of the verbose preference");
 * logger.warn("Emitted regardless of the verbose preference");
 * ```
 */
export const logger = Logger.getInstance();
