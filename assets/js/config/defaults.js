export const DEFAULT_SETTINGS = {
  appName: 'Minha Feira',
  currency: 'BRL',
  modules: {
    dashboard: true, shopping: true, history: true, reports: true,
    inventory: true, admin: true, analyticsAdvanced: true,
    aiSuggestions: true, familySync: true, receiptOCR: true, receiptAI: true
  },
  categories: [
    'Mercearia','Hortifruti','Carnes','Frios e laticínios',
    'Limpeza','Higiene','Bebidas','Pet','Farmácia','Outros'
  ],
  units: ['un','kg','g','L','ml','cx','pct','fardo','bandeja','metro','par','dz'],
  shoppingTypes: [
    'Feira semanal','Feira mensal','Feira complementar',
    'Reposição','Atacado','Personalizada'
  ],
  places: [
    'Mercado','Feira livre','Açougue','Atacado',
    'Farmácia','Padaria','Galego do Queijo','Leve Mais','Atacadão','Outro'
  ],
  brands: [
    'Kicaldo','Turquesa','Urbano','Tio João','Primor',
    'Italac','Betânia','Piracanjuba','Outros'
  ],
  stockLevels: ['normal','baixo','crítico','acabou'],
  differenceReasons: ['Desconto','Promoção','Item removido','Erro de preço','Arredondamento','Outro']
};
