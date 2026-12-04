import type { CalculationResults } from '../../domain/calculator/CalculatorModels';
import type { RecipeRequest } from '../RecipePromptBuilder';
import { LLMError } from '../LLMError';
import { SOAP_LIMITS, isAdditiveMenu, isCoconutOil, isSuitableLiquid } from '../rules/SoapRecipeRules';
import type { GeneratedRecipe } from '../schemas/GeneratedRecipeSchema';

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const nonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
const within = (value: number, min: number, max: number) => Number.isFinite(value) && value >= min && value <= max;

const invalidRecipe = (issues: string[]) =>
    new LLMError('validation', `A receita não cumpre as normas de formulação. ${issues.join(' ')}`);

export class GeneratedRecipeValidator {
    static validateRequest({ catalog, prompt, targetOilsWeight }: RecipeRequest) {
        const ingredients = [...catalog.values()];
        if (!ingredients.some(item => item.menuKey === 'baseOils') || !ingredients.some(isSuitableLiquid)) {
            throw invalidRecipe(['O catálogo disponível para este perfil precisa de um óleo base com SAP e de um líquido aquoso elegível.']);
        }
        if (!positive(targetOilsWeight) || !positive(prompt.target_lye_concentration_percent)
            || prompt.target_lye_concentration_percent >= 100) {
            throw invalidRecipe(['Verifique o peso dos óleos e a concentração de lixívia nas definições da receita.']);
        }
    }

    static validate(payload: object, { catalog, limits, targetOilsWeight }: RecipeRequest): GeneratedRecipe {
        const issues: string[] = [];
        const recipe = asRecord(payload);
        if (!recipe) throw invalidRecipe(['Esperava-se um objeto de receita.']);

        const { recipeName, baseOils, liquidId, additives, superfatTarget, rationale, assistant_message: assistantMessage } = recipe;
        const allowed = ['recipeName', 'baseOils', 'liquidId', 'additives', 'superfatTarget', 'rationale', 'assistant_message'];
        if (Object.keys(recipe).some(key => !allowed.includes(key))) {
            issues.push('A resposta contém campos fora do formato pedido.');
        }
        if (!nonEmptyString(recipeName) || !/^(?:Sabonete|Sabão)\s+\S/iu.test(recipeName.trim())) {
            issues.push('O nome deve começar por Sabonete ou Sabão e indicar a função principal.');
        }

        const liquid = nonEmptyString(liquidId) ? catalog.get(liquidId) : undefined;
        if (!liquid || !isSuitableLiquid(liquid)) {
            issues.push('Escolha um líquido aquoso elegível para a lixívia.');
        }
        if (!Array.isArray(rationale) || !rationale.length || !rationale.every(nonEmptyString) || !nonEmptyString(assistantMessage)) {
            issues.push('Falta uma justificação ou uma mensagem da IA.');
        }
        if (superfatTarget !== undefined && (typeof superfatTarget !== 'number'
            || !within(superfatTarget, limits.superfatRange[0], limits.superfatRange[1]))) {
            issues.push(`O alvo de superfat deve estar entre ${limits.superfatRange.join(' e ')}% para este perfil.`);
        }

        const seen = new Set(liquid ? [liquid.id] : []);
        const readItem = (value: unknown, key: 'percentage' | 'weight') => {
            const item = asRecord(value);
            if (!item || Object.keys(item).length !== 2 || !nonEmptyString(item.ingredientId) || !positive(item[key])) {
                issues.push(`Cada ingrediente deve ter um ID e ${key === 'weight' ? 'um peso positivo' : 'uma percentagem positiva'}.`);
                return undefined;
            }
            const ingredient = catalog.get(item.ingredientId);
            if (!ingredient || seen.has(item.ingredientId)) {
                issues.push(`Ingrediente indisponível para este perfil ou repetido (${item.ingredientId}).`);
                return undefined;
            }
            seen.add(item.ingredientId);
            return { ingredient, amount: item[key] as number };
        };

        if (!Array.isArray(baseOils) || !within(baseOils.length, ...SOAP_LIMITS.baseOilCount)) {
            issues.push(`A fase base precisa de ${SOAP_LIMITS.baseOilCount.join(' a ')} óleos.`);
        } else {
            let total = 0;
            let coconut = 0;
            for (const value of baseOils) {
                const item = readItem(value, 'percentage');
                if (!item) continue;
                if (item.ingredient.menuKey !== 'baseOils' || item.amount > 100) {
                    issues.push(`Óleo base ou percentagem inválida (${item.ingredient.id}).`);
                }
                total += item.amount;
                if (isCoconutOil(item.ingredient)) coconut += item.amount;
            }
            if (Math.abs(total - 100) > 0.000001) issues.push('As percentagens da fase base devem somar 100%.');
            if (limits.coconutPercent !== undefined && coconut > limits.coconutPercent) {
                issues.push(`O óleo de coco excede ${limits.coconutPercent}% para este perfil.`);
            }
        }

        if (additives !== undefined && !Array.isArray(additives)) {
            issues.push('Os aditivos devem ser uma lista.');
        } else if (Array.isArray(additives)) {
            let essentialWeight = 0;
            let additiveWeight = 0;
            let citricAcidCount = 0;
            for (const value of additives) {
                const item = readItem(value, 'weight');
                if (!item) continue;
                if (!isAdditiveMenu(item.ingredient.menuKey)) {
                    issues.push(`Ingrediente fora das fases de aditivos (${item.ingredient.id}).`);
                }
                additiveWeight += item.amount;
                if (item.ingredient.flags?.citricAcid) citricAcidCount++;
                if (item.ingredient.menuKey === 'essentialOils') essentialWeight += item.amount;
            }
            if (citricAcidCount > 1) issues.push('Inclua o ácido cítrico apenas uma vez.');
            if (additiveWeight >= targetOilsWeight) issues.push('O peso total dos aditivos deve ser inferior ao dos óleos base.');
            if (100 * essentialWeight / targetOilsWeight > limits.essentialOilPercent + 0.000001) {
                issues.push(`Os óleos essenciais excedem ${limits.essentialOilPercent}% dos óleos base para este perfil.`);
            }
        }

        if (issues.length) throw invalidRecipe(issues);
        return recipe as GeneratedRecipe;
    }

    static validateCalculation(results: CalculationResults) {
        if (!positive(results.alkaliAmount) || !positive(results.waterAmount) || !positive(results.totalFats)) {
            throw invalidRecipe(['A calculadora devolveu valores inválidos para a fórmula.']);
        }
        if (!within(results.superfatFinal, 0, SOAP_LIMITS.maxFinalSuperfatPercent + 0.000001)) {
            throw invalidRecipe([`O superfat final calculado excede o limite de ${SOAP_LIMITS.maxFinalSuperfatPercent}% ou é inválido.`]);
        }
        const waterPercent = 100 * results.waterAmount / results.totalFats;
        if (!within(waterPercent, ...SOAP_LIMITS.waterPercentOfBaseOils)) {
            throw invalidRecipe([
                `A água calculada corresponde a ${waterPercent.toFixed(1)}% do peso dos óleos base.`,
                `O intervalo permitido é ${SOAP_LIMITS.waterPercentOfBaseOils.join('–')}%. Reveja a concentração de lixívia.`
            ]);
        }
    }
}
