export class LLMError extends Error {
    debug?: {
        prompt: object;
        response?: object;
        responseText?: string;
        responseLabel: string;
    };

    constructor(
        readonly kind: 'timeout' | 'api' | 'invalid_json' | 'validation',
        message: string,
        readonly cause?: unknown
    ) {
        super(message);
        this.name = 'LLMError';
    }
}
