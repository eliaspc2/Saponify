import { BackupService } from '../../backend/application/backup/BackupService';
import type { ISyncProvider } from '../../backend/infrastructure/sync/ISyncProvider';
import { SettingsService } from '../../backend/infrastructure/services/SettingsService';
import { AutoBackupStorage } from '../../backend/infrastructure/storage/AutoBackupStorage';
import { getDataVersion } from '../../backend/shared/versioning/dataVersion';
import type { CalculatorUseCase } from '../../backend/application/calculator/CalculatorUseCase';
import type { CalculatorInput, CalculatorResult, ScaleRecipeByPhase1TotalInput } from '../../backend/domain/calculator/CalculatorModels';
import { StorageKeys } from '../../shared/constants/StorageKeys';
import { AppConstants } from '../../shared/constants/AppConstants';
import { LLMProvider } from '../../backend/ai/LLMProvider';
import { RecipePromptBuilder, type RecipeRequest } from '../../backend/ai/RecipePromptBuilder';
import { GeneratedRecipeValidator } from '../../backend/ai/validators/GeneratedRecipeValidator';
import { LLMError } from '../../backend/ai/LLMError';
import { isAdditiveMenu, SOAP_LIMITS } from '../../backend/ai/rules/SoapRecipeRules';
import type { GeneratedRecipe } from '../../backend/ai/schemas/GeneratedRecipeSchema';
import { IngredientService } from '../../backend/infrastructure/services/IngredientService';
import { RecipeService } from '../../backend/infrastructure/services/RecipeService';
import { ClientService } from '../../backend/infrastructure/services/ClientService';
import { IdService } from '../../backend/shared/ids/IdService';
import { getVersionInfo } from '../../backend/shared/versioning/VersionService';
import { AnalyticsUseCase } from '../../backend/application/analytics/AnalyticsUseCase';
import type { ProductionStats } from '../../backend/domain/analytics/productionAnalytics';
import type { ClientConsumptionStats } from '../../backend/domain/analytics/clientConsumptionAnalytics';
import type { ClientConsumptionAlertResult } from '../../backend/domain/analytics/clientConsumptionAlert';
import type { Recipe, RecipeIngredient } from '../../shared/types/Recipe';
import type { Questionnaire } from '../../shared/types/Questionnaire';
import type { AppSettings } from '../../shared/settings/AppSettings';

type AppControllerDeps = {
    backupService: BackupService;
    syncProvider?: ISyncProvider | null;
    settingsService: SettingsService;
    calculatorUseCase: CalculatorUseCase;
    onRemoteDataApplied?: (confirmed: boolean) => void;
    canApplyRemote?: () => boolean;
};

const SYNC_PENDING_IMPORT_KEY = StorageKeys.SYNC_PENDING_IMPORT;

export class AppController {
    private backupService: BackupService;
    private syncProvider: ISyncProvider | null;
    private settingsService: SettingsService;
    private storage: AutoBackupStorage;
    private lastDataVersion: string;
    private dataVersionTimer: number | null = null;
    private pendingBackupTimer: number | null = null;
    private calculatorUseCase: CalculatorUseCase;
    private llmProvider: LLMProvider;
    private analyticsUseCase: AnalyticsUseCase;
    private applyingRemote = false;
    private disposed = false;
    private initPromise: Promise<boolean> | null = null;
    private onRemoteDataApplied?: (confirmed: boolean) => void;
    private canApplyRemote: () => boolean;

    constructor({ backupService, syncProvider, settingsService, calculatorUseCase, onRemoteDataApplied, canApplyRemote }: AppControllerDeps) {
        this.backupService = backupService;
        this.syncProvider = syncProvider ?? null;
        this.settingsService = settingsService;
        this.storage = new AutoBackupStorage();
        this.lastDataVersion = getDataVersion();
        this.calculatorUseCase = calculatorUseCase;
        this.llmProvider = new LLMProvider(this.settingsService);
        this.analyticsUseCase = AnalyticsUseCase.getInstance();
        this.onRemoteDataApplied = onRemoteDataApplied;
        this.canApplyRemote = canApplyRemote || (() => true);
    }

    // Contract: initialize orchestration (sync bootstrap + pending import handling).
    public async init(): Promise<boolean> {
        this.disposed = false;
        if (this.initPromise) {
            const applied = await this.initPromise;
            this.startWatchingState();
            return applied;
        }
        this.initPromise = this.initialize();
        return this.initPromise;
    }

    private async initialize(): Promise<boolean> {
        const versionInfo = getVersionInfo();
        console.info('[Noviessence] App Version Info');
        console.info('App version:', versionInfo.appVersion);
        console.info('Data schema: v' + versionInfo.dataSchemaVersion);
        console.info('Domain fingerprint:', versionInfo.recipeDomainFingerprint);
        console.info('Build time:', versionInfo.buildTime);

        this.backupService.setSyncProvider(this.syncProvider);
        try {
            if (localStorage.getItem(SYNC_PENDING_IMPORT_KEY) !== 'true' && this.hasLocalChangesSinceAutoBackup()) {
                await this.backupService.performAutoBackupNow({ sync: false });
            }
            if (this.syncProvider) {
                await this.syncProvider.start();
            }
            return await this.handlePendingImport();
        } finally {
            this.startWatchingState();
        }
    }

    public dispose(): void {
        this.disposed = true;
        if (this.dataVersionTimer !== null) window.clearInterval(this.dataVersionTimer);
        if (this.pendingBackupTimer !== null) window.clearTimeout(this.pendingBackupTimer);
        this.dataVersionTimer = null;
        this.pendingBackupTimer = null;
    }

    public getSyncNotice(): string {
        const error = localStorage.getItem(StorageKeys.SYNC_LAST_ERROR);
        if (error) return error;
        return localStorage.getItem(SYNC_PENDING_IMPORT_KEY) === 'true'
            ? 'Atualização remota pendente. Termine a edição ou reveja a sincronização nas Configurações.'
            : '';
    }

    // Contract: calculate recipe using backend use-case (no UI logic).
    public calculateRecipe(input: CalculatorInput): CalculatorResult {
        const settings = this.settingsService.getSettings();
        return this.calculatorUseCase.calculate({
            ...input,
            curingBarDimensions: input.curingBarDimensions || {
                lengthCm: settings.curingBarLengthCm,
                widthCm: settings.curingBarWidthCm,
                heightCm: settings.curingBarHeightCm
            }
        });
    }

    // Contract: rescale complete recipe from a new Phase 1 total (delegates to backend use-case).
    public scaleRecipeByPhase1Total(input: ScaleRecipeByPhase1TotalInput): Recipe {
        return this.calculatorUseCase.scaleRecipeByPhase1Total(input);
    }

    // Contract: high-level status for external integrations (no IO, no side-effects).
    public hasAIConfigured(): boolean {
        return this.llmProvider.isConfigured();
    }

    // Contract: production analytics (delegates to backend application use case).
    public getProductionStats(lastMonths: number): ProductionStats {
        return this.analyticsUseCase.getProductionStats(lastMonths);
    }

    // Contract: client consumption analytics (delegates to backend application use case).
    public getClientConsumptionStats(clientId: string): ClientConsumptionStats {
        return this.analyticsUseCase.getClientConsumptionStats(clientId);
    }

    // Contract: client consumption alert (delegates to backend application use case).
    public getClientConsumptionAlert(clientId: string): ClientConsumptionAlertResult {
        return this.analyticsUseCase.getClientConsumptionAlert(clientId);
    }

    // Contract: fetch available LLM models via backend provider.
    public async getAvailableLLMModels(settings?: AppSettings): Promise<string[]> {
        return this.llmProvider.listModels(settings);
    }

    public async generateRecipeFromAI(params: {
        clientId: string;
        questionnaire: Partial<Questionnaire>;
        feedback?: string;
        replaceRecipeId?: string;
    }): Promise<Recipe> {
        const { clientId, questionnaire, feedback, replaceRecipeId } = params;
        const client = ClientService.getInstance().getById(clientId);
        if (!client) throw new Error('Cliente não encontrado.');
        const existingRecipe = replaceRecipeId ? RecipeService.getInstance().getById(replaceRecipeId) ?? null : null;
        if (existingRecipe && existingRecipe.clientId !== clientId) throw new Error('Receita indisponível para este cliente.');

        const recipe = await this.generateAIRecipe({ client, questionnaire, feedback, existingRecipe });
        RecipeService.getInstance().save(recipe);
        return recipe;
    }

    public async generateCalculatorRecipeFromAI(params: { message: string; currentRecipe?: Recipe | null }): Promise<Recipe> {
        const feedback = params.message.trim();
        if (!feedback) throw new Error('Mensagem inválida para a IA.');
        const existingRecipe = params.currentRecipe ?? null;
        const client = existingRecipe?.clientId ? ClientService.getInstance().getById(existingRecipe.clientId) : undefined;
        return this.generateAIRecipe({ client, feedback, existingRecipe });
    }

    private async generateAIRecipe({ client, questionnaire, feedback, existingRecipe }: {
        client: ReturnType<ClientService['getById']>;
        questionnaire?: Partial<Questionnaire>;
        feedback?: string;
        existingRecipe: Recipe | null;
    }): Promise<Recipe> {
        if (!this.llmProvider.isConfigured()) throw new Error('IA não configurada.');

        const ingredientService = IngredientService.getInstance();
        await ingredientService.loadInitialData();
        const ingredients = ingredientService.getAll();
        const settings = this.settingsService.getSettings();
        const userMessage = feedback?.trim();
        const feedbackCombined = [existingRecipe?.aiFeedback?.trim(), userMessage].filter(Boolean).join('\n---\n');
        const request = new RecipePromptBuilder().buildRecipePrompt({
            client,
            questionnaire,
            availableIngredients: ingredients,
            targetLyeConcentration: existingRecipe?.waterConcentration ?? settings.defaultWaterConcentration,
            defaultSuperfat: settings.defaultSuperfat,
            userFeedback: feedbackCombined,
            currentRecipe: existingRecipe
        });

        const { validated, response } = await this.llmProvider.generateAndValidateRecipe(request);
        const recipe = this.mapGeneratedRecipe(validated, request, existingRecipe, client?.id ?? null);
        const calculation = this.calculateRecipe({ recipe, ingredients });
        try {
            GeneratedRecipeValidator.validateCalculation(calculation.results);
        } catch (error) {
            if (error instanceof LLMError) {
                error.debug = { prompt: request.prompt, response, responseLabel: 'Receita rejeitada pela calculadora' };
            }
            throw error;
        }

        const now = new Date().toISOString();
        return {
            ...calculation.normalizedRecipe,
            aiRationale: validated.rationale,
            aiFeedback: feedbackCombined,
            aiConversation: [
                ...(existingRecipe?.aiConversation || []),
                ...(userMessage ? [{ role: 'user' as const, message: userMessage, timestamp: now }] : []),
                { role: 'assistant', message: validated.assistant_message, timestamp: now }
            ],
            aiLastPrompt: request.prompt,
            aiLastResponse: response,
            aiLastResponseAt: now
        };
    }

    private onStateChanged(): void {
        if (this.disposed || this.applyingRemote || localStorage.getItem(SYNC_PENDING_IMPORT_KEY) === 'true') return;
        if (this.pendingBackupTimer) {
            window.clearTimeout(this.pendingBackupTimer);
        }
        this.pendingBackupTimer = window.setTimeout(async () => {
            this.pendingBackupTimer = null;
            if (this.disposed || this.applyingRemote || localStorage.getItem(SYNC_PENDING_IMPORT_KEY) === 'true') return;
            try {
                if (this.shouldForceBackupForSync()) {
                    await this.backupService.performAutoBackupNow();
                } else {
                    await this.backupService.performAutoBackup();
                }
                this.onBackupCompleted();
            } catch (error) {
                console.warn('Automatic backup failed:', error);
            }
        }, AppConstants.APP_STATE_BACKUP_DEBOUNCE_MS);
    }

    private onBackupCompleted(): void {
        // Hook for future orchestration steps
    }

    private startWatchingState(): void {
        if (this.disposed || this.dataVersionTimer !== null) return;
        this.dataVersionTimer = window.setInterval(() => {
            if (this.applyingRemote) return;
            if (localStorage.getItem(SYNC_PENDING_IMPORT_KEY) === 'true') {
                void this.handlePendingImport().catch(error => console.warn('Remote import failed:', error));
                return;
            }
            const currentVersion = getDataVersion();
            if (currentVersion && currentVersion !== this.lastDataVersion) {
                this.lastDataVersion = currentVersion;
                this.onStateChanged();
            }
        }, AppConstants.APP_STATE_POLL_INTERVAL_MS);
    }

    public async applyPendingRemote(): Promise<boolean> {
        return this.handlePendingImport(true);
    }

    private async handlePendingImport(manual = false): Promise<boolean> {
        const pending = localStorage.getItem(SYNC_PENDING_IMPORT_KEY);
        if (pending !== 'true' || this.applyingRemote || this.disposed || (!manual && !this.canApplyRemote())) return false;
        const stagedVersion = localStorage.getItem('saponify_sync_pending_data_version');
        if (stagedVersion !== null && stagedVersion !== getDataVersion()) {
            localStorage.setItem(StorageKeys.SYNC_LAST_ERROR, 'Existem alterações locais após a receção remota. Exporte os dados locais antes de importar o remoto.');
            return false;
        }

        this.applyingRemote = true;
        if (this.pendingBackupTimer !== null) window.clearTimeout(this.pendingBackupTimer);
        this.pendingBackupTimer = null;
        const previousVersion = getDataVersion();
        try {
            const data = this.syncProvider?.getPendingRemoteData
                ? this.syncProvider.getPendingRemoteData()
                : localStorage.getItem('saponify_sync_pending_payload') || this.storage.getData();
            if (!data) return false;
            let ok = false;
            if (data && data.startsWith(AppConstants.ENCRYPTED_PREFIX)) {
                const settings = this.settingsService.getSettings();
                ok = await this.backupService.restoreAutoBackup(settings.autoBackupPassword, { preserveCurrentSettings: true, expectedDataVersion: previousVersion });
            } else if (data) {
                ok = await this.backupService.importAllData(data, { preserveCurrentSettings: true, expectedDataVersion: previousVersion });
            }

            if (ok) {
                localStorage.setItem(StorageKeys.DATA_VERSION, previousVersion);
                this.lastDataVersion = previousVersion;
                if (this.syncProvider?.confirmRemoteImport && !this.syncProvider.confirmRemoteImport()) {
                    localStorage.setItem(StorageKeys.SYNC_LAST_ERROR, 'Não foi possível confirmar a importação remota.');
                    this.onRemoteDataApplied?.(false);
                    return false;
                }
                localStorage.removeItem(SYNC_PENDING_IMPORT_KEY);
                localStorage.removeItem('saponify_sync_pending_data_version');
                localStorage.removeItem('saponify_sync_pending_payload');
                this.onRemoteDataApplied?.(true);
                return true;
            }

            localStorage.setItem(StorageKeys.SYNC_LAST_ERROR, 'Não foi possível aplicar o backup remoto. Os dados continuam pendentes.');
            return false;
        } finally {
            this.applyingRemote = false;
        }
    }

    private hasLocalChangesSinceAutoBackup(): boolean {
        const dataVersionRaw = getDataVersion();
        const snapshotVersion = this.storage.getSnapshotDataVersion();
        if (snapshotVersion !== null) return dataVersionRaw !== snapshotVersion;
        const dataVersionMs = Number(dataVersionRaw);
        if (!Number.isFinite(dataVersionMs) || dataVersionMs <= 0) {
            return false;
        }
        const autoBackupTimestamp = this.storage.getTimestamp();
        if (!autoBackupTimestamp) {
            return true;
        }
        const autoBackupMs = Date.parse(autoBackupTimestamp) || 0;
        return dataVersionMs > autoBackupMs;
    }

    private shouldForceBackupForSync(): boolean {
        if (!this.syncProvider) return false;
        const provider = this.syncProvider as { isSyncActive?: () => boolean };
        if (typeof provider.isSyncActive === 'function') {
            return provider.isSyncActive();
        }
        return true;
    }

    private mapGeneratedRecipe(
        generated: GeneratedRecipe,
        request: RecipeRequest,
        existing: Recipe | null,
        clientId: string | null
    ): Recipe {
        const now = new Date().toISOString();
        const { catalog, targetOilsWeight, initialSuperfat, prompt } = request;
        const toIngredient = (ingredientId: string, amount: number, percentage: number): RecipeIngredient => ({
            id: IdService.create(),
            ingredientId,
            name: catalog.get(ingredientId)!.name,
            amount,
            percentage
        });

        const recipe: Recipe = {
            ...existing,
            id: existing?.id ?? IdService.create(),
            code: existing?.code ?? RecipeService.getInstance().getNextCode(),
            date: existing?.date ?? now.split('T')[0],
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
            clientId: existing?.clientId ?? clientId,
            name: generated.recipeName.trim(),
            notes: existing?.notes ?? '',
            alkali: SOAP_LIMITS.alkali,
            superfat: generated.superfatTarget ?? initialSuperfat,
            waterConcentration: prompt.target_lye_concentration_percent,
            fats: generated.baseOils.map(({ ingredientId, percentage }) =>
                toIngredient(ingredientId, targetOilsWeight * percentage / 100, percentage)),
            liquids: [{ ...toIngredient(generated.liquidId, 0, 0), role: 'water' }],
            functionalAdditives: [],
            lyeAdditives: [],
            traceAdditives: [],
            superfatOils: [],
            essentialOils: []
        };
        for (const { ingredientId, weight } of generated.additives || []) {
            const menuKey = catalog.get(ingredientId)?.menuKey;
            if (isAdditiveMenu(menuKey)) {
                recipe[menuKey].push(toIngredient(ingredientId, weight, 100 * weight / targetOilsWeight));
            }
        }
        return Object.assign(recipe, { source: 'ai' as const });
    }
}
