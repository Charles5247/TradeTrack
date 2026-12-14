export const geminiFailureMessages = {
  configuration: 'Gemini is not configured for the selected model. Check the server settings.',
  busy: 'Gemini is busy or the usage limit was reached. Please try again later.',
  timeout: 'Gemini took too long to respond. Try a smaller request or retry when connected.',
  network: 'Gemini is unavailable right now. Please try again when connected.',
  incomplete: 'Gemini could not finish this response. Try a smaller request.',
  refused: 'Gemini could not read this source. Try a clearer document or enter the details manually.',
  invalid: 'Gemini returned an invalid draft. Review your source and try again.',
} as const;

export type GeminiFailureCode = keyof typeof geminiFailureMessages;

export class GeminiRequestError extends Error {
  constructor(readonly code: GeminiFailureCode) {
    super(geminiFailureMessages[code]);
    this.name = 'GeminiRequestError';
  }
}
