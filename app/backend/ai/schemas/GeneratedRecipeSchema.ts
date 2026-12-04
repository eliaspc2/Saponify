export type GeneratedRecipe = {
    recipeName: string;
    baseOils: Array<{ ingredientId: string; percentage: number }>;
    liquidId: string;
    additives?: Array<{ ingredientId: string; weight: number }>;
    superfatTarget?: number;
    rationale: string[];
    assistant_message: string;
};

export const GeneratedRecipeSchema = {
    recipeName: 'string',
    baseOils: [{ ingredientId: 'string', percentage: 'number' }],
    liquidId: 'string',
    'additives?': [{ ingredientId: 'string', weight: 'number' }],
    'superfatTarget?': 'number',
    rationale: ['string'],
    assistant_message: 'string'
} as const;
