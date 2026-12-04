const assert = require('node:assert/strict');
const fs = require('node:fs');
const { build } = require('esbuild');

async function run() {
    const bundle = await build({
        stdin: {
            contents: `
                export { AppController } from './app/orchestrator/services/AppController';
                export { createCalculatorUseCase } from './app/orchestrator/services/CalculatorUseCaseFactory';
                export { ClientService } from './app/backend/infrastructure/services/ClientService';
                export { IngredientService } from './app/backend/infrastructure/services/IngredientService';
                export { RecipeService } from './app/backend/infrastructure/services/RecipeService';
                export { parseIngredientCSV } from './app/backend/domain/ingredients/IngredientCsvParser';
                export { RecipePromptBuilder } from './app/backend/ai/RecipePromptBuilder';
                export { GeneratedRecipeValidator } from './app/backend/ai/validators/GeneratedRecipeValidator';
                export { DEFAULT_SETTINGS } from './app/shared/types/Settings';
            `,
            resolveDir: process.cwd()
        },
        define: { 'import.meta.env.BASE_URL': '"/"' },
        bundle: true, platform: 'node', format: 'cjs', write: false
    });
    const data = new Map();
    global.localStorage = {
        getItem: key => data.get(key) ?? null,
        setItem: (key, value) => data.set(key, String(value)),
        removeItem: key => data.delete(key)
    };
    const loaded = { exports: {} };
    new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(loaded, loaded.exports, require);
    const {
        AppController, createCalculatorUseCase, ClientService, IngredientService, RecipeService, parseIngredientCSV,
        RecipePromptBuilder, GeneratedRecipeValidator, DEFAULT_SETTINGS
    } = loaded.exports;

    const client = { id: 'crm-client-091', name: 'Joana de Teste', email: 'joana@example.test', phone: '+351 999 000 111', address: 'Rua Exemplo 7' };
    const questionnaire = {
        id: 'questionnaire-007', clientName: client.name, clientId: client.id,
        date: '2022-05-01', createdAt: '2022-05-01', ageGroup: '18–40 anos',
        skinProblems: ['Eczema'], animalProductRestrictions: 'Vegano', allergiesOther: 'Amêndoas',
        usageZones: [''], medicationsOther: '', specialCareHabits: `Pele sensível. ${client.name} ${client.email} ${client.phone} ${client.address}`
    };
    IngredientService.getInstance().replaceAll(parseIngredientCSV(fs.readFileSync('public/data/ingredients.csv', 'utf8')));
    const ingredients = IngredientService.getInstance().getAll();
    const settings = { ...DEFAULT_SETTINGS, llmBaseUrl: 'http://127.0.0.1:1234/v1', llmModel: 'teste' };
    const saved = [];
    ClientService.getInstance().getById = id => id === client.id ? client : undefined;
    RecipeService.getInstance().save = recipe => saved.push(recipe);
    const controller = new AppController({
        backupService: {}, settingsService: { getSettings: () => settings }, calculatorUseCase: createCalculatorUseCase()
    });

    const context = new RecipePromptBuilder().buildRecipePrompt({
        questionnaire, client, availableIngredients: ingredients,
        targetLyeConcentration: settings.defaultWaterConcentration, defaultSuperfat: settings.defaultSuperfat
    });
    const { prompt, catalog } = context;
    assert.equal(prompt.client_questionnaire.ageGroup, questionnaire.ageGroup);
    assert.deepEqual(prompt.client_questionnaire.skinProblems, ['Eczema']);
    assert.ok(!('usageZones' in prompt.client_questionnaire));
    assert.ok(!('available_ingredients_by_phase' in prompt));
    assert.ok(!('current_recipe' in prompt));
    assert.ok(!('user_feedback' in prompt));
    const olive = catalog.get(prompt.example.baseOils[0].ingredientId);
    assert.ok(olive.sapNaOH > 0);
    assert.ok(prompt.available_ingredients.find(item => item.id === olive.id).fattyAcids.oleic > 0);
    for (const privateValue of [client.id, client.name, client.email, client.phone, client.address, questionnaire.id, questionnaire.date]) {
        assert.ok(!JSON.stringify(prompt).includes(privateValue));
    }
    assert.ok(!prompt.available_ingredients.some(item => /banha|sebo|amêndoas|álcool/i.test(item.name)));
    assert.ok(!prompt.available_ingredients.some(item => item.menuKey === 'essentialOils'));
    assert.equal(new Set(prompt.available_ingredients.map(item => item.id)).size, prompt.available_ingredients.length);
    assert.deepEqual(GeneratedRecipeValidator.validate(prompt.example, context), prompt.example);

    const citric = [...catalog.values()].find(item => item.flags?.citricAcid);
    const goodResponse = { ...prompt.example, additives: [{ ingredientId: citric.id, weight: 5 }] };
    let answer = goodResponse;
    let sent;
    global.fetch = async (_url, init) => {
        const payload = JSON.parse(init.body);
        const promptText = payload.messages.at(-1).content;
        sent = JSON.parse(promptText);
        assert.equal(promptText, JSON.stringify(sent));
        return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(answer) } }] }) };
    };
    const recipe = await controller.generateRecipeFromAI({ clientId: client.id, questionnaire, feedback: `Menos perfume para ${client.name}` });
    assert.equal(recipe.clientId, client.id);
    assert.equal(recipe.superfat, 8);
    assert.equal(recipe.fats[0].amount, 1000);
    assert.ok(recipe.liquids[0].amount > 250);
    assert.equal(recipe.lyeAdditives.length, 1, 'citric acid is represented a single time');
    assert.equal(saved.length, 1);
    assert.equal(sent.user_feedback, 'Menos perfume para [omitido]');
    const results = controller.calculateRecipe({ recipe, ingredients }).results;
    assert.ok(results.alkaliAmount > 0 && results.superfatFinal > 0 && results.properties.conditioning > 0);

    const invalidRecipes = [
        { ...goodResponse, baseOils: [null] },
        { ...goodResponse, baseOils: [{ ingredientId: 'inventado', percentage: 100 }] },
        { ...goodResponse, baseOils: [{ ingredientId: olive.id, percentage: -100 }] },
        { ...goodResponse, baseOils: [{ ingredientId: olive.id, percentage: 99 }] },
        { ...goodResponse, additives: [{ ingredientId: citric.id, weight: 5 }, { ingredientId: citric.id, weight: 5 }] },
        { ...goodResponse, liquidId: citric.id },
        { ...goodResponse, superfatTarget: 1 },
        { ...goodResponse, naoh: 150 }
    ];
    for (answer of invalidRecipes) {
        await assert.rejects(() => controller.generateRecipeFromAI({ clientId: client.id, questionnaire }), { kind: 'validation' });
    }
    assert.equal(saved.length, 1, 'invalid recipes must not be persisted');

    answer = goodResponse;
    const revised = await controller.generateCalculatorRecipeFromAI({ message: 'Mantém a fórmula', currentRecipe: recipe });
    assert.equal(revised.id, recipe.id);
    assert.ok(sent.current_recipe);
    assert.ok(!JSON.stringify(sent).includes(client.id));
    assert.equal(saved.length, 1, 'calculator revisions remain drafts');
    settings.defaultWaterConcentration = 49;
    await assert.rejects(() => controller.generateRecipeFromAI({ clientId: client.id, questionnaire }), {
        kind: 'validation', message: /água calculada/
    });
    assert.equal(saved.length, 1);
    console.log('ai-recipe: ok');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
