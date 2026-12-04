import { SettingsService } from '../infrastructure/services/SettingsService';
import { LLMClient, type LLMProviderType } from './LLMClient';
import { GeneratedRecipeValidator } from './validators/GeneratedRecipeValidator';
import type { GeneratedRecipe } from './schemas/GeneratedRecipeSchema';
import type { RecipeRequest } from './RecipePromptBuilder';
import { LLMError } from './LLMError';
import {
    isLocalLLMBaseUrl,
    resolveLLMConfiguration,
    type AppSettings
} from '../../shared/types/Settings';

type ResolvedLLMSettings = {
    provider: LLMProviderType;
    apiKey: string;
    baseUrl: string;
    model: string;
};

export class LLMProvider {
    private settingsService: SettingsService;

    constructor(settingsService?: SettingsService) {
        this.settingsService = settingsService || SettingsService.getInstance();
    }

    isConfigured(): boolean {
        const settings = this.resolveSettings();
        if (!settings.model) return false;
        if (settings.provider === 'ollama') return !!settings.baseUrl;
        return !!settings.apiKey || (settings.provider === 'openai-compatible' && isLocalLLMBaseUrl(settings.baseUrl));
    }

    async generateJson(prompt: object): Promise<object> {
        const settings = this.resolveSettings();
        if (!settings.model) {
            throw new Error('Modelo LLM não configurado.');
        }
        if (settings.provider !== 'ollama'
            && !(settings.provider === 'openai-compatible' && isLocalLLMBaseUrl(settings.baseUrl))
            && !settings.apiKey) {
            throw new Error('API key do LLM não configurada.');
        }

        const client = new LLMClient(settings);
        return client.generateJson(prompt);
    }

    async generateAndValidateRecipe(request: RecipeRequest): Promise<{ validated: GeneratedRecipe; response: object }> {
        const { prompt } = request;
        let response: object | undefined;
        try {
            GeneratedRecipeValidator.validateRequest(request);
            response = await this.generateJson(prompt);
            return { validated: GeneratedRecipeValidator.validate(response, request), response };
        } catch (error) {
            const failure = error instanceof LLMError ? error : new LLMError(
                'api', error instanceof Error ? error.message : 'Erro ao gerar receita com IA.', error
            );
            failure.debug = {
                prompt,
                response,
                responseText: response ? JSON.stringify(response) : failure.message,
                responseLabel: response ? 'Resposta da IA (inválida)' : 'Erro da IA'
            };
            throw failure;
        }
    }

    async listModels(overrides?: AppSettings): Promise<string[]> {
        const settings = this.resolveSettings(overrides);
        if (settings.provider !== 'ollama'
            && !(settings.provider === 'openai-compatible' && isLocalLLMBaseUrl(settings.baseUrl))
            && !settings.apiKey) {
            throw new Error('API key do LLM não configurada.');
        }
        const client = new LLMClient(settings);
        return client.listModels();
    }

    private resolveSettings(overrides?: AppSettings): ResolvedLLMSettings {
        const settings = overrides || this.settingsService.getSettings() as AppSettings;
        return resolveLLMConfiguration(settings);
    }
}
