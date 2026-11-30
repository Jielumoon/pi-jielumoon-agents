const MODEL_IDENTITY = /^[^\s/]+\/[^\s]+$/;

function validateModelPreference(value: unknown, label: string): string {
  if (typeof value !== "string" || !MODEL_IDENTITY.test(value))
    throw new Error(`${label} 必须使用 provider/model-id 格式`);
  return value;
}

export function getModelPreferences(type: {
  models?: unknown;
  model?: unknown;
}): string[] | undefined {
  const hasModels = type.models !== undefined;
  const hasModel = type.model !== undefined;
  if (hasModels && hasModel) throw new Error("models 和 model 只能设置其中一个");
  if (hasModels) {
    if (!Array.isArray(type.models))
      throw new Error("models 必须是 provider/model-id 字符串数组");
    if (type.models.length === 0)
      throw new Error("models 不能为空；删除此字段可继承父会话或默认模型");
    const models = type.models.map((value, index) =>
      validateModelPreference(value, `models[${index}]`),
    );
    if (new Set(models).size !== models.length)
      throw new Error("models 包含重复项");
    return [...models];
  }
  if (hasModel) return [validateModelPreference(type.model, "model")];
  return undefined;
}

export function modelIdentity(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`;
}

export class ModelPreferenceError extends Error {
  constructor(
    message: string,
    readonly scopedModelFiltering: boolean,
  ) {
    super(message);
  }

  get summary(): string {
    return this.scopedModelFiltering
      ? "/scoped-models 中没有可用的首选模型；请调整范围或此代理类型的 models。"
      : "没有可用的首选模型；请检查提供商凭证或此代理类型的 models。";
  }
}

export function selectPreferredModel(
  type: { name: string; models?: unknown; model?: unknown },
  eligibleModels: readonly { model: { provider: string; id: string } }[],
  scopedModelFiltering = true,
): string | undefined {
  const preferences = getModelPreferences(type);
  if (preferences === undefined) return undefined;
  const available = eligibleModels.map(({ model }) => modelIdentity(model));
  for (const preference of preferences) {
    if (available.includes(preference)) return preference;
  }
  const preferenceList = `[${preferences.join(", ")}]`;
  const availableList = available.length === 0 ? "（无）" : `[${available.join(", ")}]`;
  if (!scopedModelFiltering) {
    throw new ModelPreferenceError(
      `代理类型 ${JSON.stringify(type.name)} 的首选模型 ${preferenceList} 均不可用。可用模型：${availableList}。请更新此代理类型的 models 列表。`,
      false,
    );
  }
  throw new ModelPreferenceError(
    `代理类型 ${JSON.stringify(type.name)} 的首选模型 ${preferenceList} 在 /scoped-models 中均不可用。范围内可用模型：${availableList}。请更新 /scoped-models 或此代理类型的 models 列表。`,
    true,
  );
}
