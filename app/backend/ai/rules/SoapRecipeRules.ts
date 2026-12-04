import type { Ingredient } from '../../../shared/types/Ingredient';
import type { Questionnaire } from '../../../shared/types/Questionnaire';

export const SOAP_LIMITS = {
    alkali: 'NaOH',
    baseOilCount: [1, 6],
    waterPercentOfBaseOils: [25, 40],
    sensitiveCoconutPercent: 20,
    defaultEssentialOilPercent: 1,
    childEssentialOilPercent: 0.5,
    maxFinalSuperfatPercent: 15
} as const;

export const RECIPE_RULES = [
    'Segurança primeiro. Respeita alergias, restrições éticas e idade; prefere fórmulas simples, suaves e sem alegações terapêuticas.',
    'Usa os sinais de pele, a zona, os hábitos e a frequência para personalizar. Equilibra suavidade, limpeza, espuma e durabilidade. Em caso de dúvida, reduz os aditivos.',
    'Usa IDs do catálogo e segue menuKey: baseOils na base (percentagens somam 100); liquids ou lyeLiquids para liquidId; functionalAdditives, lyeAdditives, traceAdditives, superfatOils ou essentialOils em additives (peso em g).',
    'Usa apenas líquido aquoso, preferindo água destilada. Sem perfume sintético. O limite total de óleos essenciais é uma percentagem dos óleos base. Respeita também o limite específico de cada óleo para a zona de uso; perante incerteza, omite-os.',
    'Sal, se indicado: 5 g por 500 g de óleos. Mel ou açúcar, se indicado: cerca de 5 g por kg de óleos. Se a água for dura, prefere ácido cítrico quando compatível com as restrições e disponível; inclui-o uma única vez.',
    'A aplicação calcula os pesos de base, NaOH, água, compensação do ácido cítrico, superfat final, propriedades e cura. superfatTarget é opcional e só deve ser proposto para ajustar o alvo inicial dentro dos limites.',
    'Nome em PT-PT: Sabonete para uso cutâneo ou Sabão para uso doméstico, seguido da função principal e até dois qualificadores. Sem dados pessoais, quantidades ou alegações promocionais.',
    'Devolve só o objeto JSON descrito, com uma justificação breve e uma mensagem curta para o utilizador.'
];

export type RecipeProfile = Partial<Pick<Questionnaire,
    'ageGroup' | 'usageFrequency' | 'usageZones' | 'previousReaction' | 'extraSoapInfo' |
    'oiliness' | 'drynessAfterWash' | 'irritationFrequency' | 'skinProblems' | 'skinProblemsOther' |
    'medications' | 'medicationsOther' | 'extraSkinDetails' | 'sweatIntensity' | 'environmentType' |
    'sunReaction' | 'extraEnvironmentInfo' | 'dailyProducts' | 'dailyProductsOther' | 'specialCareHabits' |
    'allergies' | 'allergiesOther' | 'animalProductRestrictions' | 'animalProductRestrictionsOther' |
    'personalConvictions'
>>;

export const normalizeText = (value = '') =>
    value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

const INFANT_SUPERFAT_RANGES = new Map<string, readonly [number, number]>([
    ['0-6 meses', [12, 15]],
    ['6-12 meses', [10, 12]],
    ['1-2 anos', [10, 12]],
    ['2-3 anos', [8, 10]]
]);

export const getProfileLimits = (profile?: RecipeProfile) => {
    const age = normalizeText(profile?.ageGroup).replace(/[–—]/g, '-');
    const infantRange = INFANT_SUPERFAT_RANGES.get(age);
    const youngChild = age === '3-5 anos';
    const child = youngChild || age === '5-12 anos' || age === '12-18 anos';
    const sensitive = !!infantRange
        || /eczema|rosacea|psoriase|urticaria/.test(normalizeText(profile?.skinProblems?.join(' ')))
        || /frequencia|frequentemente/.test(normalizeText(profile?.irritationFrequency))
        || normalizeText(profile?.previousReaction).startsWith('sim');
    const dry = normalizeText(profile?.drynessAfterWash) === 'frequentemente';
    const oily = normalizeText(profile?.oiliness) === 'quase sempre';
    const daily = normalizeText(profile?.usageFrequency).includes('duas vezes');
    const sensitiveZone = profile?.usageZones?.some(zone => normalizeText(zone).includes('intim'));
    const allergies = normalizeText(profile?.allergiesOther || (normalizeText(profile?.allergies) === 'outra' ? '' : profile?.allergies));
    const fragranceAllergy = /\b(aromas?|perfumes?|fragrancias?|oleos? essenciais?)\b/.test(allergies);
    const superfatRange = infantRange ?? (sensitive ? [8, 12]
        : dry ? [7, 10]
        : oily && !daily ? [2, 4]
        : profile ? [5, 7] : [2, 12]);
    return {
        superfatRange,
        essentialOilPercent: sensitive || sensitiveZone || fragranceAllergy ? 0
            : child ? SOAP_LIMITS.childEssentialOilPercent : SOAP_LIMITS.defaultEssentialOilPercent,
        ...(youngChild ? { essentialOilTypes: ['lavanda', 'laranja doce'] } : {}),
        ...(sensitive || dry || child ? { coconutPercent: SOAP_LIMITS.sensitiveCoconutPercent } : {}),
        ...(infantRange ? { colorants: false } : {})
    };
};

export const ingredientText = (ingredient: Ingredient) => normalizeText(
    [ingredient.name, ingredient.inci, ingredient.category, ...(ingredient.tags || [])].join(' ')
);

export const isCoconutOil = (ingredient: Ingredient) =>
    /\b(coco|cocos nucifera|coconut|cocoate)\b/.test(ingredientText(ingredient));

export const isAlkali = (ingredient: Ingredient) => ingredient.kind === 'lye' ||
    /\b(naoh|koh|soda caustica|potassa|sodium hydroxide|potassium hydroxide|hidroxido de (sodio|potassio))\b/.test(ingredientText(ingredient));

export const isLiquidMenu = (key?: string) => key === 'liquids' || key === 'lyeLiquids';

export const isSuitableLiquid = (ingredient: Ingredient) => isLiquidMenu(ingredient.menuKey)
    && !/\b(alcohol|alcool|ethanol|etanol)\b/.test(ingredientText(ingredient))
    && (ingredient.kind === 'water' || (ingredient.waterPercent ?? 0) > 0
        || /\b(agua|aqua|water|infusao|infusion|hidrolato|hydrosol)\b/.test(ingredientText(ingredient)));

export const ADDITIVE_MENUS = ['functionalAdditives', 'lyeAdditives', 'traceAdditives', 'superfatOils', 'essentialOils'] as const;
export type AdditiveMenu = typeof ADDITIVE_MENUS[number];
export const isAdditiveMenu = (key?: string): key is AdditiveMenu => ADDITIVE_MENUS.some(menu => menu === key);

export const isAllowedForProfile = (ingredient: Ingredient, profile?: RecipeProfile) => {
    const text = ingredientText(ingredient);
    if (/\b(fragrancia sintetica|synthetic fragrance|parfum)\b/.test(text)) return false;
    const restriction = normalizeText(profile?.animalProductRestrictions);
    const pork = /\b(banha|lard|porco|lardate|sus scrofa)\b/.test(text);
    const beef = /\b(sebo|tallow|vaca|bovino|tallowate)\b/.test(text);
    const animalFat = pork || beef || /\b(lanolina|lanolin|gordura animal)\b/.test(text);
    const animalProducts = /\b(mel|honey|leite|milk|cera de abelha|beeswax|cera alba|cera flava)\b/.test(text);
    if (restriction.startsWith('vegan') && (animalFat || animalProducts)) return false;
    if (restriction.startsWith('vegetarian') && animalFat) return false;
    if (restriction.includes('sem vaca') && (beef || /\b(leite|milk)\b/.test(text))) return false;
    if (restriction.includes('sem porco') && pork) return false;

    const allergies = normalizeText(profile?.allergiesOther || profile?.allergies)
        .split(/[,;\/\n]|\s+e\s+/)
        .map(term => term.replace(/^alergia\s+(aos?|as?)\s+/, '').trim());
    const ingredientTerms = ` ${text.replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
    return !allergies.some(term => term.length >= 3 && ingredientTerms.includes(` ${term} `));
};
