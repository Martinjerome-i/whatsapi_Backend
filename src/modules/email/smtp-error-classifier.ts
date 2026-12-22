export type SmtpErrorCategory = 'TRANSIENT' | 'PERMANENT';

export interface ClassifiedSmtpError {
  category: SmtpErrorCategory;
  code: string;
  message: string;
  isAmbiguousTimeout: boolean;
}

interface SmtpLikeError {
  code?: unknown;
  responseCode?: unknown;
  command?: unknown;
  message?: unknown;
}

const PERMANENT_MESSAGE_PATTERNS = [
  /SMTP_HOST is not configured/i,
  /SMTP_FROM_EMAIL is not configured/i,
  /SMTP is disabled/i,
  /No recipients defined/i,
  /Invalid login/i,
  /Authentication failed/i,
];

const AMBIGUOUS_CODES = new Set(['ETIMEDOUT', 'ECONNRESET', 'ESOCKET', 'EPIPE']);

export function classifySmtpError(error: unknown): ClassifiedSmtpError {
  const err = (typeof error === 'object' && error !== null ? error : {}) as SmtpLikeError;
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof err.message === 'string'
        ? err.message
        : 'SMTP delivery failed';

  const code = typeof err.code === 'string' ? err.code.toUpperCase() : 'UNKNOWN';
  const responseCode = typeof err.responseCode === 'number' ? err.responseCode : undefined;
  const command = typeof err.command === 'string' ? err.command.toUpperCase() : undefined;

  const isAmbiguousTimeout =
    (AMBIGUOUS_CODES.has(code) || /timeout|socket close|connection closed/i.test(rawMessage)) &&
    (command === 'DATA' || /DATA/i.test(rawMessage));

  if (code === 'EAUTH' || responseCode === 535) {
    return {
      category: 'PERMANENT',
      code: responseCode ? `SMTP_${responseCode}` : 'EAUTH',
      message: rawMessage,
      isAmbiguousTimeout: false,
    };
  }

  if (responseCode !== undefined && responseCode >= 500 && responseCode < 600) {
    return {
      category: 'PERMANENT',
      code: `SMTP_${responseCode}`,
      message: rawMessage,
      isAmbiguousTimeout: false,
    };
  }

  if (PERMANENT_MESSAGE_PATTERNS.some((re) => re.test(rawMessage))) {
    return {
      category: 'PERMANENT',
      code: code !== 'UNKNOWN' ? code : 'CONFIG_OR_PAYLOAD',
      message: rawMessage,
      isAmbiguousTimeout: false,
    };
  }

  if (responseCode !== undefined && responseCode >= 400 && responseCode < 500) {
    return {
      category: 'TRANSIENT',
      code: `SMTP_${responseCode}`,
      message: rawMessage,
      isAmbiguousTimeout: false,
    };
  }

  return {
    category: 'TRANSIENT',
    code,
    message: isAmbiguousTimeout ? `[AMBIGUOUS_DELIVERY] ${rawMessage}` : rawMessage,
    isAmbiguousTimeout,
  };
}
