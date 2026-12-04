import type { Client } from '../../shared/types/Client';
import type { Ingredient } from '../../shared/types/Ingredient';
import type { Questionnaire } from '../../shared/types/Questionnaire';
import type { Recipe, RecipeIngredient } from '../../shared/types/Recipe';
import { GeneratedRecipeSchema, type GeneratedRecipe } from './schemas/GeneratedRecipeSchema';
import {
    ADDITIVE_MENUS, getProfileLimits, ingredientText, isAdditiveMenu, isAlkali, isAllowedForProfile,
    isSuitableLiquid, normalizeText, RECIPE_RULES, SOAP_LIMITS, type RecipeProfile
} from './rules/SoapRecipeRules';

type RecipePromptParams = {
    questionnaire?: Partial<Questionnaire>;
    client?: Client | null;
    availableIngredients: Ingredient[];
    targetLyeConcentration: number;
    defaultSuperfat: number;
    userFeedback?: string;
    currentRecipe?: Recipe | null;
};

const PROFILE_FIELDS: ReadonlyArray<keyof RecipeProfile> = [
    'ageGroup', 'usageFrequency', 'usageZones', 'previousReaction', 'extraSoapInfo',
    'oiliness', 'drynessAfterWash', 'irritationFrequency', 'skinProblems', 'skinProblemsOther',
    'medications', 'medicationsOther', 'extraSkinDetails', 'sweatIntensity', 'environmentType',
    'sunReaction', 'extraEnvironmentInfo', 'dailyProducts', 'dailyProductsOther', 'specialCareHabits',
    'allergies', 'allergiesOther', 'animalProductRestrictions', 'animalProductRestrictionsOther',
    'personalConvictions'
];

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const redactIdentifyingText = (client?: Client | null, questionnaire?: Partial<Questionnaire>) => {
    const privateFields = [
        client?.id, client?.name, client?.email, client?.phone, client?.address,
        questionnaire?.id, questionnaire?.clientId, questionnaire?.clientName
    ].flatMap(value => value?.trim() ? [value.trim()] : [])
        .sort((a, b) => b.length - a.length);

    return (value: string) => {
        let cleaned = value.trim().replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[omitido]');
        for (const field of privateFields) {
            cleaned = cleaned.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(field)}(?![\\p{L}\\p{N}])`, 'giu'), '[omitido]');
        }
        return cleaned.replace(/(?<![\p{L}\p{N}])\+?(?:\d[ ().-]*){8,14}\d(?![\p{L}\p{N}])/gu, '[omitido]');
    };
};

const selectProfile = (questionnaire: Partial<Questionnaire> | undefined, redact: (value: string) => string): RecipeProfile | undefined => {
    if (!questionnaire) return undefined;
    const entries = PROFILE_FIELDS.flatMap((field): Array<[typeof field, string | string[]]> => {
        const value = questionnaire[field];
        if (typeof value === 'string' && value.trim()) return [[field, redact(value)]];
        if (!Array.isArray(value)) return [];
        const values = value.filter(item => typeof item === 'string' && item.trim()).map(redact);
        return values.length ? [[field, values]] : [];
    });
    return entries.length ? Object.fromEntries(entries) : undefined;
};

const nonZeroValues = (values: object) =>
    Object.fromEntries(Object.entries(values).filter(([, value]) => Number.isFinite(value) && value !== 0));

const optionalValues = (values: object) => Object.fromEntries(Object.entries(values)
    .filter(([, value]) => value !== undefined && value !== null && value !== ''
        && (typeof value !== 'object' || Object.keys(value).length > 0)));

const hasSap = (ingredient: Ingredient) => [ingredient.sapNaOH, ingredient.sapKOH]
    .some(value => Number.isFinite(value) && value > 0);

const withMenuKey = (ingredient: Ingredient): Ingredient => {
    if (ingredient.menuKey) return ingredient;
    const category = normalizeText(ingredient.category);
    if (ingredient.kind === 'water') return { ...ingredient, menuKey: 'lyeLiquids' };
    if (category.includes('essencia') || category.includes('aroma')) return { ...ingredient, menuKey: 'essentialOils' };
    if (category.includes('superfat')) return { ...ingredient, menuKey: 'superfatOils' };
    if (ingredient.kind === 'oil') return { ...ingredient, menuKey: 'baseOils' };
    if (category.includes('funciona')) return { ...ingredient, menuKey: 'functionalAdditives' };
    if (category.includes('lixivia') && ingredient.kind === 'additive') return { ...ingredient, menuKey: 'lyeAdditives' };
    if (ingredient.kind === 'additive') return { ...ingredient, menuKey: 'traceAdditives' };
    return ingredient;
};

const getAvailableIngredients = (ingredients: Ingredient[], profile?: RecipeProfile) => {
    const limits = getProfileLimits(profile);
    const catalog = new Map<string, Ingredient>();
    for (const original of ingredients) {
        const ingredient = withMenuKey(original);
        if (!ingredient.id || catalog.has(ingredient.id) || isAlkali(ingredient) || !isAllowedForProfile(ingredient, profile)) continue;
        if (ingredient.menuKey === 'baseOils' && (ingredient.kind !== 'oil' || !hasSap(ingredient))) continue;
        if (ingredient.menuKey === 'superfatOils' && ingredient.kind !== 'oil') continue;
        if (ingredient.menuKey === 'essentialOils' && (!limits.essentialOilPercent
            || (limits.essentialOilTypes && !limits.essentialOilTypes.includes(normalizeText(ingredient.name))))) continue;
        if ('colorants' in limits && ingredient.menuKey === 'traceAdditives'
            && /corante|pigmento|annatto|urucum|curcuma|acafrao/.test(ingredientText(ingredient))) continue;
        if (ingredient.menuKey === 'baseOils' || isSuitableLiquid(ingredient) || isAdditiveMenu(ingredient.menuKey)) {
            catalog.set(ingredient.id, ingredient);
        }
    }
    return catalog;
};

const compactIngredient = (ingredient: Ingredient, redact: (value: string) => string) => optionalValues({
    id: ingredient.id,
    menuKey: ingredient.menuKey,
    name: ingredient.name,
    inci: ingredient.inci?.trim(),
    description: ingredient.descriptionFragment ? redact(ingredient.descriptionFragment) : undefined,
    notes: ingredient.notes ? redact(ingredient.notes) : undefined,
    sapNaOH: ingredient.sapNaOH || undefined,
    sapKOH: ingredient.sapKOH || undefined,
    iodine: ingredient.iodine || undefined,
    ins: ingredient.ins || undefined,
    waterPercent: ingredient.waterPercent || undefined,
    properties: nonZeroValues(ingredient.properties || {}),
    fattyAcids: nonZeroValues(ingredient.fattyAcids || {}),
    citricAcid: ingredient.flags?.citricAcid || undefined
});

const activeIngredients = (items: RecipeIngredient[] | undefined, catalog: Map<string, Ingredient>) =>
    (items || []).filter(item => item.amount > 0 && catalog.has(item.ingredientId));

const buildRevision = (recipe: Recipe, catalog: Map<string, Ingredient>, total: number) => optionalValues({
    baseOils: activeIngredients(recipe.fats, catalog).map(item => ({
        ingredientId: item.ingredientId,
        percentage: Number((100 * item.amount / total).toFixed(2))
    })),
    liquidId: recipe.liquids?.find(item => catalog.has(item.ingredientId))?.ingredientId,
    additives: ADDITIVE_MENUS.flatMap(menu => activeIngredients(recipe[menu], catalog))
        .map(item => ({ ingredientId: item.ingredientId, weight: item.amount }))
});

export type RecipeRequest = ReturnType<RecipePromptBuilder['buildRecipePrompt']>;

export class RecipePromptBuilder {
    buildRecipePrompt(params: RecipePromptParams) {
        const { questionnaire, client, currentRecipe, targetLyeConcentration, defaultSuperfat } = params;
        const redact = redactIdentifyingText(client, questionnaire);
        const profile = selectProfile(questionnaire, redact);
        const limits = getProfileLimits(profile);
        const catalog = getAvailableIngredients(params.availableIngredients, profile);
        const existingWeight = (currentRecipe?.fats || []).reduce((total, item) =>
            total + (Number.isFinite(item.amount) && item.amount > 0 ? item.amount : 0), 0);
        const targetOilsWeight = existingWeight || 1000;
        const [min, max] = limits.superfatRange;
        const requestedSuperfat = currentRecipe?.superfat ?? defaultSuperfat;
        const initialSuperfat = Number.isFinite(requestedSuperfat)
            ? Math.min(max, Math.max(min, requestedSuperfat)) : (min + max) / 2;

        const olive = [...catalog.values()].find(item => item.menuKey === 'baseOils'
            && /\b(azeite|olive|oliva|olivate)\b/.test(ingredientText(item)));
        const water = [...catalog.values()].find(item => isSuitableLiquid(item)
            && /\b(agua|aqua|water)\b/.test(normalizeText(item.name + ' ' + item.inci)));
        const example: GeneratedRecipe | undefined = olive && water ? {
            recipeName: 'Sabonete Suavizante',
            baseOils: [{ ingredientId: olive.id, percentage: 100 }],
            liquidId: water.id,
            rationale: ['Base simples de azeite, sem aditivos.'],
            assistant_message: 'Propus uma fórmula simples e sem perfume.'
        } : undefined;
        const lastReply = currentRecipe?.aiConversation?.slice().reverse().find(turn => turn.role === 'assistant')?.message;

        const prompt = {
            rules: RECIPE_RULES,
            limits: { ...SOAP_LIMITS, ...limits },
            target_oils_weight_g: targetOilsWeight,
            target_lye_concentration_percent: targetLyeConcentration,
            initial_superfat_percent: initialSuperfat,
            ...(profile ? { client_questionnaire: profile } : {}),
            available_ingredients: [...catalog.values()].map(item => compactIngredient(item, redact)),
            ...(params.userFeedback?.trim() ? { user_feedback: redact(params.userFeedback) } : {}),
            ...(existingWeight && currentRecipe ? { current_recipe: buildRevision(currentRecipe, catalog, existingWeight) } : {}),
            ...(lastReply?.trim() ? { last_assistant_message: redact(lastReply) } : {}),
            response_schema: GeneratedRecipeSchema,
            ...(example ? { example } : {})
        };
        return { prompt, catalog, limits, targetOilsWeight, initialSuperfat };
    }
}
