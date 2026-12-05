import { BasePage, BasePageState } from '../../core/BasePage';
import { SettingsService } from '../../../backend/infrastructure/services/SettingsService';
import type { AppSettings } from '../../../shared/settings/AppSettings';
import { isLocalLLMBaseUrl } from '../../../shared/types/Settings';
import { StorageKeys } from '../../../shared/constants/StorageKeys';
import { AppConstants } from '../../../shared/constants/AppConstants';
import { Save, RefreshCw, Upload, Download, Database, Lock, Cloud, Eye, EyeOff, Sparkles } from 'lucide-react';
import { BackupService, type AutoBackupInfo } from '../../../backend/application/backup/BackupService';
import { FirestoreSyncService } from '../../../orchestrator/services/FirestoreSyncService';
import type { AppController } from '../../../orchestrator/services/AppController';
import { showToast } from '../../components/Toast';

type SettingsPageProps = {
    appController: AppController;
    onEditingChange?: (editing: boolean) => void;
};

interface SettingsState extends BasePageState {
    settings: AppSettings;
    syncEnabled: boolean;
    deviceId: string;
    authEmail: string;
    authUid: string;
    syncPassword: string;
    showSyncPassword: boolean;
    showBackupPassword: boolean;
    lastSyncSuccess: string;
    lastSyncError: string;
    remoteUpdatedAt: string;
    remoteDeviceId: string;
    localBackupUpdatedAt: string;
    localBackupSize: string;
    localBackupCount: number;
    localBackups: AutoBackupInfo[];
    isRestoringBackup: boolean;
    restoringBackupTimestamp: string | null;
    llmApiKeyDraft: string;
    llmApiKeyTouched: boolean;
    hasStoredLlmKey: boolean;
    showLlmApiKey: boolean;
    llmModelManual: boolean;
    llmModelsLoading: boolean;
    llmModelsStatus: { message: string; error: boolean } | null;
    syncBusy: boolean;
}

const SYNC_ENABLED_KEY = StorageKeys.SYNC_ENABLED;
const DEVICE_ID_KEY = StorageKeys.DEVICE_ID;
const SYNC_LAST_SUCCESS_KEY = StorageKeys.SYNC_LAST_SUCCESS;
const SYNC_LAST_ERROR_KEY = StorageKeys.SYNC_LAST_ERROR;
const SYNC_PASSWORD_KEY = StorageKeys.SYNC_PASSWORD;
const DEFAULT_LLM_BASE_URL = 'https://api.openai.com/v1';
const ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1';
const OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
const CODEX_ROUTER_BASE_URL = 'http://127.0.0.1:18430/api/openai/v1';

const isCodexRouter = (settings: AppSettings): boolean =>
    settings.llmProvider === 'openai-compatible'
    && settings.llmBaseUrl.trim().replace(/\/+$/, '') === CODEX_ROUTER_BASE_URL;

const parseFiniteNumber = (value: string, fallback: number): number => {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : fallback;
};

export class SettingsPage extends BasePage<SettingsPageProps, SettingsState> {
    private statusTimer: number | null = null;
    private unmounted = false;
    private modelRequestId = 0;

    protected getInitialState(): Partial<SettingsState> {
        const storedSettings = SettingsService.getInstance().getSettings();
        const storedEnabled = localStorage.getItem(SYNC_ENABLED_KEY);
        const storedDeviceId = localStorage.getItem(DEVICE_ID_KEY) || '';
        const storedLastSync = localStorage.getItem(SYNC_LAST_SUCCESS_KEY) || '';
        const storedLastError = localStorage.getItem(SYNC_LAST_ERROR_KEY) || '';
        const initialBackups = BackupService.getInstance().listAutoBackups();
        const latestInitialBackup = initialBackups[0];
        const storedSyncPassword = localStorage.getItem(SYNC_PASSWORD_KEY) || '';
        const hasStoredLlmKey = !!(storedSettings.llmApiKey || storedSettings.openaiApiKey);
        const normalizedLlmProvider = storedSettings.llmProvider || 'openai-compatible';
        const normalizedLlmModel = storedSettings.llmModel;
        const normalizedLlmBaseUrl = storedSettings.llmBaseUrl || storedSettings.openaiBaseUrl || DEFAULT_LLM_BASE_URL;
        const storedLlmModels = storedSettings.llmModels;
        return {
            settings: {
                ...storedSettings,
                llmProvider: normalizedLlmProvider,
                llmBaseUrl: normalizedLlmBaseUrl,
                llmModel: normalizedLlmModel,
                llmModels: storedLlmModels,
                openaiBaseUrl: normalizedLlmBaseUrl,
                openaiModel: normalizedLlmModel,
                openaiModels: storedLlmModels
            },
            syncEnabled: storedEnabled === null ? true : storedEnabled === 'true',
            deviceId: storedDeviceId,
            authEmail: '',
            authUid: '',
            syncPassword: storedSyncPassword,
            showSyncPassword: false,
            showBackupPassword: false,
            lastSyncSuccess: storedLastSync,
            lastSyncError: storedLastError,
            remoteUpdatedAt: '',
            remoteDeviceId: '',
            localBackupUpdatedAt: latestInitialBackup?.timestamp || '',
            localBackupSize: latestInitialBackup ? `${latestInitialBackup.sizeBytes} bytes` : '0 bytes',
            localBackupCount: initialBackups.length,
            localBackups: initialBackups,
            isRestoringBackup: false,
            restoringBackupTimestamp: null,
            llmApiKeyDraft: '',
            llmApiKeyTouched: false,
            hasStoredLlmKey,
            showLlmApiKey: false,
            llmModelManual: false,
            llmModelsLoading: false,
            llmModelsStatus: null,
            syncBusy: false
        };
    }

    async componentDidMount() {
        this.unmounted = false;
        const { settings } = this.state;
        if (settings.llmProvider === 'openai-compatible'
            && (settings.llmApiKey || isLocalLLMBaseUrl(settings.llmBaseUrl))) {
            void this.handleRefreshModels();
        }
        this.statusTimer = window.setInterval(() => {
            this.setState({
                lastSyncSuccess: localStorage.getItem(SYNC_LAST_SUCCESS_KEY) || '',
                lastSyncError: localStorage.getItem(SYNC_LAST_ERROR_KEY) || ''
            });
            this.refreshLocalBackupStatus();
        }, 2000);
        try {
        const user = await FirestoreSyncService.getInstance().getCurrentUserAsync();
        if (this.unmounted) return;
        if (user) {
            this.setState({
                authEmail: user.email || '',
                authUid: user.uid || ''
            });
        }
        this.refreshLocalBackupStatus();
        } catch (error) {
            if (!this.unmounted) this.setState({ lastSyncError: String(error) });
        }
    }

    componentWillUnmount() {
        this.unmounted = true;
        this.modelRequestId++;
        if (this.statusTimer !== null) window.clearInterval(this.statusTimer);
        this.props.onEditingChange?.(false);
    }

    componentDidUpdate() {
        const current = SettingsService.getInstance().getSettings();
        const withoutMetadata = (settings: AppSettings) => ({
            ...settings, lastAutoBackup: '', llmModels: [], openaiModels: []
        });
        const settingsChanged = JSON.stringify(withoutMetadata(this.state.settings))
            !== JSON.stringify(withoutMetadata(current));
        this.props.onEditingChange?.(this.state.syncBusy || this.state.isRestoringBackup || settingsChanged
            || this.state.llmApiKeyTouched
            || this.state.syncPassword !== (localStorage.getItem(SYNC_PASSWORD_KEY) || '')
            || this.state.syncEnabled !== (localStorage.getItem(SYNC_ENABLED_KEY) !== 'false'));
    }

    private async handleRefreshModels(showList = false) {
        const requestId = ++this.modelRequestId;
        this.setState({ llmModelsLoading: true, llmModelsStatus: null });
        try {
            const draft = { ...this.state.settings };
            if (this.state.llmApiKeyTouched) {
                draft.llmApiKey = this.state.llmApiKeyDraft.trim();
                draft.openaiApiKey = draft.llmApiKey;
            }
            const models = await this.props.appController.getAvailableLLMModels(draft);
            const unique = Array.from(new Set(models));
            if (requestId !== this.modelRequestId) return;
            this.setState(prev => {
                if (requestId !== this.modelRequestId) return null;
                const previousModels = new Set(prev.settings.llmModels);
                const sameCatalog = showList && unique.length === previousModels.size
                    && unique.every(model => previousModels.has(model));
                const countLabel = `${unique.length} ${unique.length === 1 ? 'modelo' : 'modelos'}`;
                const message = unique.length
                    ? `Consulta concluída. O servidor devolveu ${countLabel}.${sameCatalog ? ' A lista é a mesma.' : ''}`
                    : 'O servidor não devolveu modelos.';
                return {
                    llmModelsLoading: false,
                    llmModelManual: showList && unique.length > 0 ? false : prev.llmModelManual,
                    llmModelsStatus: { message, error: false },
                    settings: { ...prev.settings, llmModels: unique, openaiModels: unique }
                };
            });
        } catch (error) {
            if (requestId !== this.modelRequestId) return;
            this.setState(() => requestId === this.modelRequestId ? {
                llmModelsLoading: false,
                llmModelsStatus: {
                    message: error instanceof Error ? error.message : 'Não foi possível obter modelos.',
                    error: true
                }
            } : null);
        }
    }

    private handleUpdate(field: keyof AppSettings, value: any) {
        this.setState(prev => ({
            settings: { ...prev.settings, [field]: value }
        }));
    }

    private handleNumericUpdate(field: keyof AppSettings, value: string) {
        this.setState(prev => ({
            settings: {
                ...prev.settings,
                [field]: parseFiniteNumber(value, Number(prev.settings[field]) || 0)
            }
        }));
    }

    private async handleSave() {
        await this.runSyncAction(async () => {
        const nextSettings = { ...this.state.settings };
        const keyChanged = this.state.llmApiKeyTouched;
        if (this.state.llmApiKeyTouched) {
            nextSettings.llmApiKey = this.state.llmApiKeyDraft.trim();
            nextSettings.openaiApiKey = nextSettings.llmApiKey;
        }
        if (!nextSettings.llmProvider) {
            nextSettings.llmProvider = 'openai-compatible';
        }
        if (!nextSettings.llmModel && !isCodexRouter(nextSettings)) {
            nextSettings.llmModel = 'gpt-4o-mini';
        }
        if (!nextSettings.llmBaseUrl) {
            nextSettings.llmBaseUrl = DEFAULT_LLM_BASE_URL;
        }
        nextSettings.openaiBaseUrl = nextSettings.llmBaseUrl;
        nextSettings.openaiModel = nextSettings.llmModel;
        nextSettings.openaiModels = nextSettings.llmModels || [];
        SettingsService.getInstance().updateSettings(nextSettings);
        this.setState({
            settings: SettingsService.getInstance().getSettings(),
            deviceId: localStorage.getItem(DEVICE_ID_KEY) || this.state.deviceId,
            llmApiKeyDraft: '',
            llmApiKeyTouched: false,
            hasStoredLlmKey: !!nextSettings.llmApiKey,
            llmModelManual: false
        }, () => {
            if (keyChanged && !this.state.llmModelsLoading && nextSettings.llmProvider === 'openai-compatible'
                && (nextSettings.llmApiKey || isLocalLLMBaseUrl(nextSettings.llmBaseUrl))) {
                void this.handleRefreshModels();
            }
        });
        this.persistSyncSettings();
        await FirestoreSyncService.getInstance().start();

        // Realizar backup automático se ativo
        if (nextSettings.autoBackupEnabled) {
            await BackupService.getInstance().performAutoBackup();
            this.refreshLocalBackupStatus();
        }

        showToast('Configurações guardadas com sucesso!', 'success');
        });
    }

    private async handleExport() {
        const json = await BackupService.getInstance().exportAllData();
        BackupService.getInstance().downloadBackup(json);
    }

    private async handleImport() {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'application/json';
        input.onchange = async (e: any) => {
            const file = e.target.files[0];
            if (!file) return;
            if (!window.confirm('Importar este backup vai substituir os dados atuais. Pretende continuar?')) return;
            await this.runSyncAction(async () => {
            const text = await file.text();
            const success = await BackupService.getInstance().importAllData(text);
            if (success) {
                showToast('Dados importados com sucesso! A página será recarregada.', 'success');
                window.setTimeout(() => location.reload(), 500);
            } else {
                showToast('Erro ao importar backup. Verifique o ficheiro.', 'error');
            }
            });
        };
        input.click();
    }

    private handleReset() {
        const confirmed = confirm('Tem a certeza que deseja repor as configuracoes e apagar TODOS os dados da app?');
        if (confirmed) {
            const keysToRemove: string[] = [];
            for (let i = 0; i < localStorage.length; i += 1) {
                const key = localStorage.key(i);
                if (key && key.startsWith(StorageKeys.PREFIX)) {
                    keysToRemove.push(key);
                }
            }
            keysToRemove.forEach((key) => localStorage.removeItem(key));
            location.reload();
        }
    }

    private async handleTestAutoBackup() {
        await this.runSyncAction(async () => {
        const result = await BackupService.getInstance().performAutoBackup();
        this.refreshLocalBackupStatus();
        this.setState({ settings: SettingsService.getInstance().getSettings() });
        showToast(result.created ? 'Backup local guardado.' : 'Backup adiado: existem dados remotos por aplicar.', result.created ? 'success' : 'warning');
        });
    }

    private async handleDownloadAutoBackup() {
        BackupService.getInstance().downloadAutoBackup();
    }

    private async handleRestoreLatestAutoBackup() {
        const latest = this.state.localBackups[0];
        if (!latest) {
            showToast('Não existem backups para restaurar.', 'warning');
            return;
        }
        await this.handleRestoreAutoBackupByTimestamp(latest.id);
    }

    private async handleRestoreAutoBackupByTimestamp(timestamp: string) {
        if (this.state.syncBusy || this.state.isRestoringBackup) return;
        if (!window.confirm('Restaurar este backup vai substituir os dados atuais. Pretende continuar?')) return;
        this.setState({ isRestoringBackup: true, restoringBackupTimestamp: timestamp });
        try {
            const password = this.state.settings.autoBackupPassword?.trim() || undefined;
            const restored = await BackupService.getInstance().restoreAutoBackupAt(timestamp, password);
            if (restored) {
                showToast('Backup restaurado com sucesso. A aplicação será recarregada.', 'success');
                window.setTimeout(() => location.reload(), 450);
                return;
            }
            showToast('Não foi possível restaurar este backup. Verifique a password.', 'error');
        } finally {
            this.setState({ isRestoringBackup: false, restoringBackupTimestamp: null });
        }
    }

    private formatBackupSize(sizeBytes: number): string {
        if (sizeBytes < 1024) return `${sizeBytes} B`;
        if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
        return `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`;
    }

    private async handleSignIn() {
        await this.runSyncAction(async () => {
        this.persistSyncSettings();
        await FirestoreSyncService.getInstance().signIn();
        const user = FirestoreSyncService.getInstance().getCurrentUser();
        this.setState({
            authEmail: user?.email || '',
            authUid: user?.uid || ''
        });
        this.refreshLocalBackupStatus();
        });
    }

    private async handleSignOut() {
        await this.runSyncAction(async () => {
        await FirestoreSyncService.getInstance().signOut();
        this.setState({
            authEmail: '',
            authUid: ''
        });
        });
    }

    private async handleForceSync() {
        await this.runSyncAction(async () => {
        this.persistSyncSettings();
        const ok = await FirestoreSyncService.getInstance().forceSyncNow();
        const lastSync = localStorage.getItem(SYNC_LAST_SUCCESS_KEY) || '';
        const lastError = localStorage.getItem(SYNC_LAST_ERROR_KEY) || '';
        this.refreshLocalBackupStatus();
        this.setState({
            lastSyncSuccess: lastSync,
            lastSyncError: lastError,
            settings: SettingsService.getInstance().getSettings()
        });
        if (!ok) {
            showToast(lastError || 'Não foi possível sincronizar agora. Verifique a autenticação e a password.', 'warning');
        } else {
            showToast('Dados enviados com sucesso.', 'success');
        }
        });
    }

    private async handleKeepLocal() {
        if (!window.confirm('Enviar a versão local vai substituir os dados remotos. Confirme apenas depois de comparar as duas versões.')) return;
        await this.runSyncAction(async () => {
            this.persistSyncSettings();
            const ok = await FirestoreSyncService.getInstance().forceSyncNow({ overwriteRemote: true });
            showToast(ok ? 'Versão local enviada.' : localStorage.getItem(SYNC_LAST_ERROR_KEY) || 'Não foi possível resolver o conflito.', ok ? 'success' : 'error');
        });
    }

    private async handleRefreshRemoteStatus() {
        await this.runSyncAction(async () => {
        const status = await FirestoreSyncService.getInstance().getRemoteStatus();
        const lastError = localStorage.getItem(SYNC_LAST_ERROR_KEY) || '';
        this.setState({
            remoteUpdatedAt: status?.updatedAt || '',
            remoteDeviceId: status?.deviceId || '',
            lastSyncError: lastError
        });
        this.refreshLocalBackupStatus();
        });
    }

    private async handlePullRemote() {
        if (!window.confirm('Importar a versão remota vai substituir os dados locais. Será descarregada uma cópia dos dados atuais antes de continuar.')) return;
        await this.runSyncAction(async () => {
        this.persistSyncSettings();
        const backup = BackupService.getInstance();
        backup.downloadBackup(await backup.exportAllData());
        const applied = await FirestoreSyncService.getInstance().pullRemoteNow();
        const lastError = localStorage.getItem(SYNC_LAST_ERROR_KEY) || '';
        this.refreshLocalBackupStatus();
        this.setState({ lastSyncError: lastError });
        if (!applied) {
            showToast('Nada para atualizar ou não foi possível puxar o remoto. Verifique autenticação e estado remoto.', 'info');
        } else {
            const ok = await this.props.appController.applyPendingRemote();
            if (ok) {
                return;
            }
            showToast('Dados remotos aplicados ao backup local, mas não foi possível restaurar. Verifique a password do backup local.', 'warning');
        }
        });
    }

    private async runSyncAction(action: () => Promise<void>) {
        if (this.state.syncBusy || this.state.isRestoringBackup) return;
        this.setState({ syncBusy: true });
        try {
            await action();
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Erro na sincronização.';
            if (!this.unmounted) this.setState({ lastSyncError: message });
            showToast(message, 'error');
        } finally {
            if (!this.unmounted) this.setState({ syncBusy: false });
        }
    }

    private refreshLocalBackupStatus() {
        const backups = BackupService.getInstance().listAutoBackups();
        const latestBackup = backups[0];
        this.setState({
            localBackupUpdatedAt: latestBackup?.timestamp || '',
            localBackupSize: latestBackup ? `${latestBackup.sizeBytes} bytes` : '0 bytes',
            localBackupCount: backups.length,
            localBackups: backups
        });
    }

    private persistSyncSettings() {
        localStorage.setItem(SYNC_ENABLED_KEY, String(this.state.syncEnabled));
        if (this.state.syncPassword.trim()) {
            localStorage.setItem(SYNC_PASSWORD_KEY, this.state.syncPassword.trim());
        } else {
            localStorage.removeItem(SYNC_PASSWORD_KEY);
        }
    }

    private handleUseCodexRouterLocal() {
        this.modelRequestId++;
        this.setState(prev => {
            const sameRouter = isCodexRouter(prev.settings);
            const model = sameRouter ? prev.settings.llmModel : '';
            const models = sameRouter ? prev.settings.llmModels : [];
            return {
                settings: {
                    ...prev.settings,
                    llmProvider: 'openai-compatible',
                    llmBaseUrl: CODEX_ROUTER_BASE_URL,
                    llmModel: model,
                    llmModels: models,
                    llmApiKey: sameRouter ? prev.settings.llmApiKey : '',
                    openaiApiKey: sameRouter ? prev.settings.openaiApiKey : '',
                    openaiBaseUrl: CODEX_ROUTER_BASE_URL,
                    openaiModel: model,
                    openaiModels: models
                },
                llmApiKeyDraft: sameRouter ? prev.llmApiKeyDraft : '',
                llmApiKeyTouched: sameRouter ? prev.llmApiKeyTouched : true,
                hasStoredLlmKey: sameRouter ? prev.hasStoredLlmKey : false,
                llmModelManual: false,
                llmModelsLoading: false,
                llmModelsStatus: null
            };
        }, () => {
            if (isCodexRouter(this.state.settings)) void this.handleRefreshModels();
        });
    }

    protected renderActions() {
        return null;
    }

    renderContent() {
        const {
            settings,
            syncEnabled,
            deviceId,
            authEmail,
            authUid,
            syncPassword,
            lastSyncSuccess,
            lastSyncError,
            remoteUpdatedAt,
            remoteDeviceId,
            localBackupUpdatedAt,
            localBackupSize,
            localBackupCount,
            localBackups,
            isRestoringBackup,
            restoringBackupTimestamp
        } = this.state;
        const { llmModelsLoading, llmModelsStatus } = this.state;
        const { llmModels } = settings;
        const aiConfigured = this.props.appController.hasAIConfigured();
        const apiKeyPlaceholder = this.state.hasStoredLlmKey && !this.state.llmApiKeyTouched
            ? '********'
            : (settings.llmProvider === 'ollama' ? 'Opcional' : 'Introduza a API key');
        const isUsingLocalCodexRouter = isCodexRouter(settings);
        const fallbackModels = settings.llmProvider === 'ollama'
            ? ['llama3.1', 'mistral', 'qwen2.5']
            : settings.llmProvider === 'anthropic'
                ? ['claude-3-5-sonnet-latest', 'claude-3-5-haiku-latest']
                : [];
        const modelsToShow = llmModels.length > 0 ? llmModels : fallbackModels;

        return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
                {/* Control Pill */}
                <div className="list-controls card" style={{ paddingLeft: '2rem', paddingRight: '2rem' }}>
                    <h2 style={{ fontSize: '1rem', fontWeight: 700, color: 'var(--color-primary-dark)' }}>Definições do Sistema</h2>
                    <div style={{ flex: 1 }}></div>
                    <div style={{ display: 'flex', gap: '0.75rem' }}>
                        <button
                            className="btn btn-secondary"
                            style={{ borderRadius: '50px', padding: '0.5rem 1.25rem' }}
                            onClick={() => this.handleReset()}
                        >
                            <RefreshCw size={16} /> Repor
                        </button>
                        <button
                            className="btn btn-primary"
                            style={{ borderRadius: '50px', padding: '0.5rem 1.5rem', fontWeight: 700 }}
                            onClick={() => this.handleSave()}
                            disabled={this.state.syncBusy}
                        >
                            <Save size={18} /> Guardar Configurações
                        </button>
                    </div>
                </div>

                {/* Grid de 2 colunas para Calculadora e Preferências */}
                <div className="settings-grid">
                    {/* Calculadora Defaults */}
                    <div className="card">
                        <h3 style={{ marginBottom: '1.5rem', borderBottom: '1px solid #f3f4f6', paddingBottom: '0.5rem' }}>Calculadora Defaults</h3>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
                            <div>
                                <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem', fontWeight: 500 }}>Superfat Padrão (%)</label>
                                <input
                                    type="number"
                                    value={settings.defaultSuperfat}
                                    onChange={(e) => this.handleNumericUpdate('defaultSuperfat', e.target.value)}
                                    style={{ width: '100%', padding: '0.6rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                />
                            </div>
                            <div>
                                <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem', fontWeight: 500 }}>Concentração de Água Padrão (%)</label>
                                <input
                                    type="number"
                                    value={settings.defaultWaterConcentration}
                                    onChange={(e) => this.handleNumericUpdate('defaultWaterConcentration', e.target.value)}
                                    style={{ width: '100%', padding: '0.6rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                />
                            </div>
                            <div>
                                <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem', fontWeight: 500 }}>Pureza do Álcali Padrão (%)</label>
                                <input
                                    type="number"
                                    value={settings.defaultAlkaliPurity}
                                    onChange={(e) => this.handleNumericUpdate('defaultAlkaliPurity', e.target.value)}
                                    style={{ width: '100%', padding: '0.6rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                />
                            </div>
                            <div>
                                <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem', fontWeight: 500 }}>Alcali Padrão</label>
                                <select
                                    value={settings.defaultAlkali}
                                    onChange={(e) => this.handleUpdate('defaultAlkali', e.target.value)}
                                    style={{ width: '100%', padding: '0.6rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                >
                                    <option value="NaOH">NaOH (Sais Sólidos)</option>
                                    <option value="KOH">KOH (Líquidos)</option>
                                </select>
                            </div>
                            <div>
                                <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem', fontWeight: 500 }}>Prefixo de Receita</label>
                                <input
                                    type="text"
                                    value={settings.recipePrefix}
                                    onChange={(e) => this.handleUpdate('recipePrefix', e.target.value)}
                                    style={{ width: '100%', padding: '0.6rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                />
                            </div>
                            <div>
                                <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem', fontWeight: 500 }}>Formato padrão da barra (100 g)</label>
                                <div className="modal-grid-3" style={{ gap: '0.75rem' }}>
                                    <label style={{ fontSize: '0.78rem', color: 'var(--color-text-secondary)' }}>Comprimento (cm)
                                        <input
                                            aria-label="Comprimento da barra em centímetros"
                                            type="number"
                                            min="1"
                                            step="0.1"
                                            value={settings.curingBarLengthCm}
                                            onChange={(e) => this.handleNumericUpdate('curingBarLengthCm', e.target.value)}
                                            style={{ width: '100%', marginTop: '0.35rem', padding: '0.6rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                        />
                                    </label>
                                    <label style={{ fontSize: '0.78rem', color: 'var(--color-text-secondary)' }}>Largura (cm)
                                        <input
                                            aria-label="Largura da barra em centímetros"
                                            type="number"
                                            min="1"
                                            step="0.1"
                                            value={settings.curingBarWidthCm}
                                            onChange={(e) => this.handleNumericUpdate('curingBarWidthCm', e.target.value)}
                                            style={{ width: '100%', marginTop: '0.35rem', padding: '0.6rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                        />
                                    </label>
                                    <label style={{ fontSize: '0.78rem', color: 'var(--color-text-secondary)' }}>Espessura (cm)
                                        <input
                                            aria-label="Espessura da barra em centímetros"
                                            type="number"
                                            min="0.5"
                                            step="0.1"
                                            value={settings.curingBarHeightCm}
                                            onChange={(e) => this.handleNumericUpdate('curingBarHeightCm', e.target.value)}
                                            style={{ width: '100%', marginTop: '0.35rem', padding: '0.6rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                        />
                                    </label>
                                </div>
                            </div>
                        </div>
                    </div>

                    {/* Preferências da Aplicação */}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
                        <div className="card" style={{ padding: '1.25rem' }}>
                            <h3 style={{ marginBottom: '1rem', borderBottom: '1px solid #f3f4f6', paddingBottom: '0.5rem' }}>Preferências da Aplicação</h3>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                                <div>
                                    <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem', fontWeight: 500 }}>Idioma</label>
                                    <select
                                        value={settings.language}
                                        onChange={(e) => this.handleUpdate('language', e.target.value)}
                                        style={{ width: '100%', padding: '0.6rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                    >
                                        <option value="pt">Português</option>
                                        <option value="en">English (Coming Soon)</option>
                                    </select>
                                </div>
                                <div>
                                    <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem', fontWeight: 500 }}>Sistema de Medida</label>
                                    <select
                                        value={settings.measurementSystem}
                                        onChange={(e) => this.handleUpdate('measurementSystem', e.target.value)}
                                        style={{ width: '100%', padding: '0.6rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                    >
                                        <option value="metric">Métrico (Gramas/Kg)</option>
                                        <option value="imperial">Imperial (Oz/Lb)</option>
                                    </select>
                                </div>
                            </div>
                        </div>

                        {/* Inteligência Artificial */}
                        <div className="card">
                            <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', marginBottom: '1.5rem', borderBottom: '1px solid #f3f4f6', paddingBottom: '0.8rem' }}>
                                <Sparkles size={20} color="var(--color-primary)" />
                                <h3 style={{ margin: 0 }}>Inteligência Artificial (LLM)</h3>
                            </div>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
                                <div style={{ fontSize: '0.85rem', color: aiConfigured ? '#15803D' : '#B45309' }}>
                                    {aiConfigured ? '✅ IA configurada' : '⚠️ IA não configurada'}
                                </div>
                                <div>
                                    <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem', fontWeight: 500 }}>Tipo de LLM</label>
                                    <select
                                        value={settings.llmProvider || 'openai-compatible'}
                                        onChange={(e) => {
                                            const provider = e.target.value as AppSettings['llmProvider'];
                                            const nextBaseUrl = provider === 'anthropic'
                                                ? ANTHROPIC_BASE_URL
                                                : provider === 'ollama'
                                                    ? OLLAMA_BASE_URL
                                                    : DEFAULT_LLM_BASE_URL;
                                            const nextModel = provider === 'anthropic'
                                                ? 'claude-3-5-sonnet-latest'
                                                : provider === 'ollama'
                                                    ? 'llama3.1'
                                                    : 'gpt-4o-mini';
                                            this.modelRequestId++;
                                            this.setState(prev => ({
                                                settings: {
                                                    ...prev.settings,
                                                    llmProvider: provider,
                                                    llmBaseUrl: nextBaseUrl,
                                                    llmModel: nextModel,
                                                    llmModels: [],
                                                    llmApiKey: '',
                                                    openaiApiKey: '',
                                                    openaiBaseUrl: nextBaseUrl,
                                                    openaiModel: nextModel,
                                                    openaiModels: []
                                                },
                                                llmApiKeyDraft: '',
                                                llmApiKeyTouched: true,
                                                hasStoredLlmKey: false,
                                                llmModelManual: false,
                                                llmModelsLoading: false,
                                                llmModelsStatus: null
                                            }));
                                        }}
                                        style={{ width: '100%', padding: '0.6rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                    >
                                        <option value="openai-compatible">OpenAI compatível</option>
                                        <option value="anthropic">Anthropic Claude</option>
                                        <option value="ollama">Ollama local</option>
                                    </select>
                                </div>
                                <div>
                                    <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem', fontWeight: 500 }}>URL Base</label>
                                    <input
                                        type="url"
                                        value={settings.llmBaseUrl || DEFAULT_LLM_BASE_URL}
                                        onChange={(e) => {
                                            const baseUrl = e.target.value;
                                            this.modelRequestId++;
                                            this.setState(prev => ({
                                                settings: {
                                                    ...prev.settings,
                                                    llmBaseUrl: baseUrl,
                                                    openaiBaseUrl: baseUrl,
                                                    llmApiKey: '',
                                                    openaiApiKey: '',
                                                    llmModels: [],
                                                    openaiModels: []
                                                },
                                                llmApiKeyDraft: '',
                                                llmApiKeyTouched: true,
                                                hasStoredLlmKey: false,
                                                llmModelManual: false,
                                                llmModelsLoading: false,
                                                llmModelsStatus: null
                                            }));
                                        }}
                                        placeholder={DEFAULT_LLM_BASE_URL}
                                        style={{ width: '100%', padding: '0.6rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                    />
                                    <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center', marginTop: '0.5rem', flexWrap: 'wrap' }}>
                                        <button
                                            className="btn btn-secondary btn-sm"
                                            type="button"
                                            onClick={() => this.handleUseCodexRouterLocal()}
                                        >
                                            Usar Codex Router local
                                        </button>
                                        {isUsingLocalCodexRouter && (
                                            <span style={{ fontSize: '0.75rem', color: '#15803D', fontWeight: 600 }}>Codex Router local selecionado</span>
                                        )}
                                    </div>
                                </div>
                                <div>
                                    <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem', fontWeight: 500 }}>API Key</label>
                                    <div style={{ position: 'relative' }}>
                                        <input
                                            type={this.state.showLlmApiKey ? 'text' : 'password'}
                                            value={this.state.llmApiKeyTouched ? this.state.llmApiKeyDraft : ''}
                                            onChange={(e) => {
                                                const apiKey = e.target.value;
                                                this.modelRequestId++;
                                                this.setState(prev => ({
                                                    settings: { ...prev.settings, llmModels: [], openaiModels: [] },
                                                    llmApiKeyDraft: apiKey,
                                                    llmApiKeyTouched: true,
                                                    llmModelsLoading: false,
                                                    llmModelsStatus: null
                                                }));
                                            }}
                                            placeholder={apiKeyPlaceholder}
                                            style={{ width: '100%', padding: '0.6rem 2.5rem 0.6rem 0.6rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                        />
                                        <button
                                            type="button"
                                            onClick={() => this.setState(prev => ({ showLlmApiKey: !prev.showLlmApiKey }))}
                                            className="icon-button"
                                            style={{ position: 'absolute', right: '0.35rem', top: '50%', transform: 'translateY(-50%)' }}
                                            title={this.state.showLlmApiKey ? 'Ocultar API key' : 'Mostrar API key'}
                                        >
                                            {this.state.showLlmApiKey ? <EyeOff size={16} /> : <Eye size={16} />}
                                        </button>
                                    </div>
                                    <p style={{ fontSize: '0.75rem', color: '#6B7280', marginTop: '0.4rem' }}>
                                        OpenAI compatível usa Bearer token. Anthropic usa API key. Ollama local pode ficar sem chave.
                                    </p>
                                </div>
                                <div>
                                    <label htmlFor="llm-model" style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem', fontWeight: 500 }}>Modelo</label>
                                    {llmModels.length > 0 && !this.state.llmModelManual ? (
                                        <select
                                            id="llm-model"
                                            value={settings.llmModel}
                                            onChange={(e) => {
                                                const model = e.target.value;
                                                this.setState(prev => ({
                                                    settings: { ...prev.settings, llmModel: model, openaiModel: model }
                                                }));
                                            }}
                                            style={{ width: '100%', padding: '0.6rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                        >
                                            {!settings.llmModel && <option value="" disabled>Escolher modelo</option>}
                                            {settings.llmModel && !llmModels.includes(settings.llmModel) && (
                                                <option value={settings.llmModel}>{settings.llmModel} (personalizado)</option>
                                            )}
                                            {modelsToShow.map((model) => (
                                                <option key={model} value={model}>{model}</option>
                                            ))}
                                        </select>
                                    ) : (
                                        <input
                                            id="llm-model"
                                            list="llm-model-options"
                                            value={settings.llmModel || ''}
                                            onChange={(e) => this.setState(prev => ({
                                                llmModelManual: true,
                                                settings: {
                                                    ...prev.settings,
                                                    llmModel: e.target.value,
                                                    openaiModel: e.target.value
                                                }
                                            }))}
                                            style={{ width: '100%', padding: '0.6rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                        />
                                    )}
                                    <datalist id="llm-model-options">
                                        {modelsToShow.map((model) => (
                                            <option key={model} value={model} />
                                        ))}
                                    </datalist>
                                    <div style={{ display: 'flex', gap: '0.75rem', marginTop: '0.5rem' }}>
                                        {llmModels.length > 0 && (
                                            <button
                                                type="button"
                                                className="btn btn-secondary btn-sm"
                                                onClick={() => this.setState(prev => ({ llmModelManual: !prev.llmModelManual }))}
                                            >
                                                {this.state.llmModelManual ? 'Escolher da lista' : 'Outro modelo…'}
                                            </button>
                                        )}
                                        <button
                                            className="btn btn-secondary btn-sm"
                                            type="button"
                                            onClick={() => this.handleRefreshModels(true)}
                                            disabled={llmModelsLoading}
                                        >
                                            {llmModelsLoading ? 'A consultar...' : 'Consultar modelos'}
                                        </button>
                                    </div>
                                    <p
                                        role="status"
                                        style={{
                                            fontSize: '0.75rem',
                                            color: llmModelsStatus?.error ? '#B91C1C' : 'var(--color-text-secondary)',
                                            margin: llmModelsStatus ? '0.4rem 0 0' : 0
                                        }}
                                    >
                                        {llmModelsStatus?.message}
                                        {llmModelsStatus?.error && llmModels.length > 0 && ' A mostrar a última lista guardada ou consultada.'}
                                    </p>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>

                {/* Backup Automático */}
                <div className="card">
                    <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', marginBottom: '1.5rem', borderBottom: '1px solid #f3f4f6', paddingBottom: '0.8rem' }}>
                        <Database size={20} color="var(--color-primary)" />
                        <h3 style={{ margin: 0 }}>Backup Automático em Tempo Real</h3>
                    </div>

                    <div style={{ marginBottom: '1.5rem', padding: '1rem', background: '#FFF7ED', borderRadius: 'var(--radius-sm)', border: '1px solid #FED7AA' }}>
                        <p style={{ fontSize: '0.85rem', color: '#9A3412', margin: 0 }}>
                            <strong>Backup local:</strong> Os dados são guardados no armazenamento deste navegador.
                            Recomendamos ativar a encriptação para proteger informações sensíveis.
                        </p>
                    </div>

                    <div className="settings-grid" style={{ gap: '2rem' }}>
                        {/* Configuração */}
                        <div>
                            <h4 style={{ fontSize: '0.9rem', fontWeight: 700, marginBottom: '1rem', color: 'var(--color-primary-dark)' }}>Configuração</h4>

                            <div style={{ marginBottom: '1.5rem' }}>
                                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
                                    <input
                                        type="checkbox"
                                        checked={settings.autoBackupEnabled}
                                        onChange={(e) => this.handleUpdate('autoBackupEnabled', e.target.checked)}
                                        style={{ width: '18px', height: '18px', cursor: 'pointer' }}
                                    />
                                    <span style={{ fontSize: '0.9rem', fontWeight: 500 }}>Ativar Backup Automático</span>
                                </label>
                            </div>

                            <div style={{ marginBottom: '1.5rem' }}>
                                <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem', fontWeight: 500 }}>
                                    <Database size={14} style={{ display: 'inline', marginRight: '0.25rem' }} />
                                    Backup em LocalStorage
                                </label>
                                <p style={{ fontSize: '0.75rem', color: '#6B7280', marginBottom: '0.75rem' }}>
                                    Os backups são guardados automaticamente no armazenamento do navegador.
                                </p>
                                <p style={{ fontSize: '0.75rem', color: '#15803D', marginBottom: '0.75rem', fontWeight: 600 }}>
                                    Backups guardados: {localBackupCount}/${AppConstants.MAX_AUTO_BACKUPS}
                                </p>
                                <button
                                    className="btn btn-secondary"
                                    onClick={() => this.handleTestAutoBackup()}
                                    disabled={!settings.autoBackupEnabled}
                                    style={{ width: '100%', marginBottom: '0.5rem' }}
                                >
                                    <Save size={16} /> Realizar Backup Agora
                                </button>
                                <button
                                    className="btn btn-secondary"
                                    onClick={() => this.handleDownloadAutoBackup()}
                                    disabled={!settings.lastAutoBackup}
                                    style={{ width: '100%' }}
                                >
                                    <Download size={16} /> Descarregar Último Backup
                                </button>
                                <button
                                    className="btn btn-secondary"
                                    onClick={() => this.handleRestoreLatestAutoBackup()}
                                    disabled={localBackupCount === 0 || isRestoringBackup}
                                    style={{ width: '100%', marginTop: '0.5rem' }}
                                >
                                    <RefreshCw size={16} /> {isRestoringBackup ? 'A restaurar...' : 'Restaurar Último Backup'}
                                </button>
                                {localBackups.length > 0 && (
                                    <div style={{ marginTop: '0.75rem', border: '1px solid #E5E7EB', borderRadius: 'var(--radius-sm)', padding: '0.5rem', background: '#F9FAFB' }}>
                                        <div style={{ fontSize: '0.75rem', fontWeight: 600, color: '#374151', marginBottom: '0.45rem' }}>
                                            Histórico de Backups
                                        </div>
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                                            {localBackups.map((backup) => (
                                                <div key={backup.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', background: '#fff', border: '1px solid #E5E7EB', borderRadius: '6px', padding: '0.45rem 0.55rem' }}>
                                                    <div style={{ fontSize: '0.75rem', color: '#4B5563' }}>
                                                        {new Date(backup.timestamp).toLocaleString('pt-PT')} · {this.formatBackupSize(backup.sizeBytes)}{backup.encrypted ? ' · encriptado' : ''}
                                                    </div>
                                                    <button
                                                        className="btn btn-secondary"
                                                        style={{ padding: '0.3rem 0.6rem', fontSize: '0.75rem' }}
                                                        disabled={isRestoringBackup}
                                                        onClick={() => this.handleRestoreAutoBackupByTimestamp(backup.id)}
                                                    >
                                                        {restoringBackupTimestamp === backup.id ? 'A restaurar...' : 'Restaurar'}
                                                    </button>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                )}
                            </div>

                            <div style={{ marginBottom: '1.5rem' }}>
                                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
                                    <input
                                        type="checkbox"
                                        checked={settings.autoBackupEncrypted}
                                        onChange={(e) => this.handleUpdate('autoBackupEncrypted', e.target.checked)}
                                        disabled={!settings.autoBackupEnabled}
                                        style={{ width: '18px', height: '18px', cursor: 'pointer' }}
                                    />
                                    <span style={{ fontSize: '0.9rem', fontWeight: 500 }}>
                                        <Lock size={14} style={{ display: 'inline', marginRight: '0.25rem' }} />
                                        Encriptar Backup
                                    </span>
                                </label>
                            </div>

                            {settings.autoBackupEncrypted && settings.autoBackupEnabled && (
                                <div>
                                    <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem', fontWeight: 500 }}>Palavra-passe de Encriptação</label>
                                    <div style={{ position: 'relative' }}>
                                        <input
                                            type={this.state.showBackupPassword ? 'text' : 'password'}
                                            value={settings.autoBackupPassword}
                                            onChange={(e) => this.handleUpdate('autoBackupPassword', e.target.value)}
                                            placeholder="Defina uma palavra-passe segura"
                                            style={{ width: '100%', padding: '0.6rem 2.5rem 0.6rem 0.6rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                        />
                                        <button
                                            type="button"
                                            onClick={() => this.setState(prev => ({ showBackupPassword: !prev.showBackupPassword }))}
                                            className="icon-button"
                                            style={{ position: 'absolute', right: '0.35rem', top: '50%', transform: 'translateY(-50%)' }}
                                            title={this.state.showBackupPassword ? 'Ocultar password' : 'Mostrar password'}
                                        >
                                            {this.state.showBackupPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                                        </button>
                                    </div>
                                    <p style={{ fontSize: '0.75rem', color: '#6B7280', marginTop: '0.5rem' }}>
                                        Esta palavra-passe será necessária para restaurar o backup. Guarde-a num local seguro.
                                    </p>
                                </div>
                            )}

                            {settings.autoBackupEnabled && settings.lastAutoBackup && (
                                <div style={{ marginTop: '1.5rem', padding: '0.75rem', background: '#F0FDF4', borderRadius: 'var(--radius-sm)', border: '1px solid #BBF7D0' }}>
                                    <p style={{ fontSize: '0.75rem', color: '#15803D', margin: 0 }}>
                                        <strong>Último backup:</strong> {new Date(settings.lastAutoBackup).toLocaleString('pt-PT', {
                                            day: '2-digit',
                                            month: '2-digit',
                                            year: 'numeric',
                                            hour: '2-digit',
                                            minute: '2-digit'
                                        })}
                                    </p>
                                </div>
                            )}

                            {settings.autoBackupEnabled && !settings.lastAutoBackup && (
                                <div style={{ marginTop: '1.5rem', padding: '0.75rem', background: '#FEF3C7', borderRadius: 'var(--radius-sm)', border: '1px solid #FDE68A' }}>
                                    <p style={{ fontSize: '0.75rem', color: '#92400E', margin: 0 }}>
                                        <strong>Nenhum backup realizado ainda.</strong> O primeiro backup será criado automaticamente.
                                    </p>
                                </div>
                            )}
                        </div>

                        {/* Backup Manual */}
                        <div>
                            <h4 style={{ fontSize: '0.9rem', fontWeight: 700, marginBottom: '1rem', color: 'var(--color-primary-dark)' }}>Backup Manual</h4>
                            <p style={{ fontSize: '0.85rem', color: 'var(--color-text-secondary)', marginBottom: '1.5rem' }}>
                                Descarregue ou importe todos os seus dados manualmente num ficheiro JSON.
                            </p>

                            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                                <div style={{ padding: '1.5rem', background: '#F0F9FF', borderRadius: 'var(--radius-md)', border: '1px solid #BAE6FD' }}>
                                    <h5 style={{ fontSize: '0.85rem', fontWeight: 700, marginBottom: '0.5rem', color: '#0369A1' }}>Exportar Tudo</h5>
                                    <p style={{ fontSize: '0.75rem', color: '#0C4A6E', marginBottom: '1rem' }}>Criar um ficheiro de backup completo sem encriptação.</p>
                                    <button className="btn btn-primary" style={{ width: '100%', background: '#0284C7' }} onClick={() => this.handleExport()}>
                                        <Download size={16} /> Descarregar Backup
                                    </button>
                                </div>

                                <div style={{ padding: '1.5rem', background: '#F0FDF4', borderRadius: 'var(--radius-md)', border: '1px solid #BBF7D0' }}>
                                    <h5 style={{ fontSize: '0.85rem', fontWeight: 700, marginBottom: '0.5rem', color: '#15803D' }}>Importar Dados</h5>
                                    <p style={{ fontSize: '0.75rem', color: '#14532D', marginBottom: '1rem' }}>Substituir todos os dados atuais por um ficheiro anterior.</p>
                                    <button className="btn btn-secondary" style={{ width: '100%', borderColor: '#22C55E' }} onClick={() => this.handleImport()}>
                                        <Upload size={16} /> Carregar Backup
                                    </button>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>

                {/* Firebase Sync */}
                <div className="card">
                    <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', marginBottom: '1.5rem', borderBottom: '1px solid #f3f4f6', paddingBottom: '0.8rem' }}>
                        <Cloud size={20} color="var(--color-primary)" />
                        <h3 style={{ margin: 0 }}>Sincronização Firebase (Firestore)</h3>
                    </div>

                    <div className="sync-grid">
                        <div className="full" style={{ padding: '1rem', background: '#FEF3C7', borderRadius: 'var(--radius-sm)', border: '1px solid #FDE68A' }}>
                            <p style={{ fontSize: '0.85rem', color: '#92400E', margin: 0 }}>
                                <strong>Nota:</strong> Se surgir “Missing or insufficient permissions”, é necessário configurar regras no Firestore para permitir leitura/escrita no caminho
                                <strong> users/&lt;uid&gt;/appState/main</strong>.
                            </p>
                        </div>

                        <div style={{ padding: '0.75rem', background: '#F3F4F6', borderRadius: 'var(--radius-sm)', border: '1px solid #E5E7EB' }}>
                            <div style={{ fontSize: '0.8rem', color: '#6B7280', marginBottom: '0.25rem' }}>Estado de Autenticação</div>
                            {authUid ? (
                                <div style={{ fontSize: '0.9rem', fontWeight: 600, color: '#111827' }}>
                                    {authEmail || 'Utilizador autenticado'} ({authUid})
                                </div>
                            ) : (
                                <div style={{ fontSize: '0.9rem', fontWeight: 600, color: '#B45309' }}>
                                    Não autenticado
                                </div>
                            )}
                            <div style={{ display: 'flex', gap: '0.75rem', marginTop: '0.75rem', flexWrap: 'wrap' }}>
                                    <button className="btn btn-primary" onClick={() => this.handleSignIn()} disabled={this.state.syncBusy}>
                                    Iniciar Sessão Google
                                </button>
                                <button className="btn btn-secondary" onClick={() => this.handleSignOut()} disabled={!authUid || this.state.syncBusy}>
                                    Terminar Sessão
                                </button>
                            </div>
                        </div>

                        <div style={{ padding: '0.75rem', background: '#F9FAFB', borderRadius: 'var(--radius-sm)', border: '1px solid #E5E7EB' }}>
                            <div style={{ fontSize: '0.8rem', color: '#6B7280', marginBottom: '0.25rem' }}>Último sync com sucesso</div>
                            <div style={{ fontSize: '0.9rem', fontWeight: 600, color: '#111827' }}>
                                {lastSyncSuccess ? new Date(lastSyncSuccess).toLocaleString('pt-PT') : '—'}
                            </div>
                            <div style={{ marginTop: '0.5rem', fontSize: '0.75rem', color: '#6B7280' }}>
                                Backup local: {localBackupUpdatedAt ? new Date(localBackupUpdatedAt).toLocaleString('pt-PT') : '—'} · {localBackupSize}
                            </div>
                            <div style={{ display: 'flex', gap: '0.75rem', marginTop: '0.75rem', flexWrap: 'wrap' }}>
                                <button className="btn btn-secondary" onClick={() => this.handleForceSync()} disabled={this.state.syncBusy}>
                                    Sincronizar Agora
                                </button>
                                <button className="btn btn-secondary" onClick={() => this.handleRefreshRemoteStatus()} disabled={this.state.syncBusy}>
                                    Verificar Estado
                                </button>
                                <button className="btn btn-secondary" onClick={() => this.handlePullRemote()} disabled={this.state.syncBusy}>
                                    Puxar Remoto
                                </button>
                            </div>
                            {lastSyncError && (
                                <div style={{ marginTop: '0.75rem', fontSize: '0.75rem', color: '#B91C1C' }}>
                                    Último erro: {lastSyncError}
                                </div>
                            )}
                            {lastSyncError.toLowerCase().includes('conflito') && (
                                <button className="btn btn-secondary" onClick={() => this.handleKeepLocal()} disabled={this.state.syncBusy}>
                                    <Upload size={16} /> Enviar versão local
                                </button>
                            )}
                        </div>

                        <div style={{ padding: '0.75rem', background: '#F3F4F6', borderRadius: 'var(--radius-sm)', border: '1px solid #E5E7EB' }}>
                            <div style={{ fontSize: '0.8rem', color: '#6B7280', marginBottom: '0.25rem' }}>Estado remoto (Firestore)</div>
                            <div style={{ fontSize: '0.85rem', color: '#111827' }}>
                                <strong>UpdatedAt:</strong> {remoteUpdatedAt ? new Date(remoteUpdatedAt).toLocaleString('pt-PT') : '—'}
                            </div>
                            <div style={{ fontSize: '0.85rem', color: '#111827' }}>
                                <strong>Device:</strong> {remoteDeviceId || '—'}
                            </div>
                        </div>

                        <div style={{ padding: '0.75rem', background: '#F9FAFB', borderRadius: 'var(--radius-sm)', border: '1px solid #E5E7EB' }}>
                            <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer', marginBottom: '0.75rem' }}>
                                <input
                                    type="checkbox"
                                    checked={syncEnabled}
                                    onChange={(e) => this.setState({ syncEnabled: e.target.checked })}
                                    style={{ width: '18px', height: '18px', cursor: 'pointer' }}
                                />
                                <span style={{ fontSize: '0.9rem', fontWeight: 500 }}>Ativar sincronização Firestore</span>
                            </label>
                            <div style={{ marginBottom: '0.75rem' }}>
                                <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.85rem', fontWeight: 500 }}>Password de Sincronização (E2E)</label>
                                <div style={{ position: 'relative' }}>
                                    <input
                                        type={this.state.showSyncPassword ? 'text' : 'password'}
                                        value={syncPassword}
                                        onChange={(e) => {
                                            this.setState({ syncPassword: e.target.value });
                                        }}
                                        placeholder="Defina uma password para encriptação ponta a ponta"
                                        style={{ width: '100%', padding: '0.55rem 2.5rem 0.55rem 0.55rem', borderRadius: 'var(--radius-sm)', border: '1px solid #d1d5db' }}
                                    />
                                    <button
                                        type="button"
                                        onClick={() => this.setState(prev => ({ showSyncPassword: !prev.showSyncPassword }))}
                                        className="icon-button"
                                        style={{ position: 'absolute', right: '0.35rem', top: '50%', transform: 'translateY(-50%)' }}
                                        title={this.state.showSyncPassword ? 'Ocultar password' : 'Mostrar password'}
                                    >
                                        {this.state.showSyncPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                                    </button>
                                </div>
                                <p style={{ fontSize: '0.75rem', color: '#6B7280', marginTop: '0.4rem' }}>
                                    Esta password é diferente do backup local e nunca é enviada ao servidor.
                                </p>
                            </div>
                            <div style={{ marginBottom: '0.75rem' }}>
                                <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.85rem', fontWeight: 500 }}>UID Autenticado</label>
                                <input
                                    type="text"
                                    value={authUid || '—'}
                                    readOnly
                                    style={{ width: '100%', padding: '0.55rem', borderRadius: 'var(--radius-sm)', border: '1px solid #e5e7eb', background: '#F9FAFB', color: '#6B7280' }}
                                />
                            </div>
                            <div>
                                <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.85rem', fontWeight: 500 }}>Device ID</label>
                                <input
                                    type="text"
                                    value={deviceId || 'Será gerado quando o sync iniciar'}
                                    readOnly
                                    style={{ width: '100%', padding: '0.55rem', borderRadius: 'var(--radius-sm)', border: '1px solid #e5e7eb', background: '#F9FAFB', color: '#6B7280' }}
                                />
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        );
    }
}
