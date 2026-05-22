export const SOURCE_LABELS = {
  yandex_market: "Яндекс Маркет",
  ozon: "Ozon",
  wildberries: "Wildberries",
  runet: "Рунет",
};

export const STATUS_LABELS = {
  completed: "Готово",
  partial: "Есть результаты",
  failed: "Нужна повторная попытка",
  running: "В обработке",
};

export const SOURCE_WEIGHTS = {
  yandex_market: 0.95,
  ozon: 0.92,
  wildberries: 0.9,
  runet: 0.72,
};

export const SOURCE_ORDER = [
  "yandex_market",
  "ozon",
  "wildberries",
  "runet",
];

export const DEFAULT_SOURCE_ORDER = [
  "yandex_market",
  "ozon",
  "wildberries",
];

export const MARKETPLACE_DOMAINS = [
  "market.yandex.ru",
  "yandex.market",
  "ozon.ru",
  "wildberries.ru",
];

export const SEARCH_HEADERS = {
  "accept-language": "ru-RU,ru;q=0.9,en;q=0.8",
  "user-agent": (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    + "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
  ),
  accept: (
    "text/html,application/xhtml+xml,application/xml;q=0.9,"
    + "image/avif,image/webp,*/*;q=0.8"
  ),
};

export const SYNONYM_GROUPS = {
  // Электроника
  смартфон: ["телефон", "мобильный", "мобильник"],
  iphone: ["айфон", "айфоны", "айфона", "айфоне", "iphones"],
  macbook: ["макбук", "макбуки", "mac book"],
  air: ["аир", "эйр"],
  ноутбук: ["лэптоп", "ноут"],
  наушники: ["гарнитура", "earbuds"],
  спиннер: ["спинер", "fidget spinner"],
  ножи: ["knife", "knives"],
  кухня: ["kitchen"],
  зонтик: ["зонт", "umbrella"],
  зонт: ["зонтик", "umbrella"],
  кубик: ["головоломка", "rubik"],
  рубика: ["рубик", "rubik"],
  флешка: ["usb-флешка", "usb накопитель", "накопитель"],
  "жесткий диск": ["hdd", "внешний диск"],
  шуруповерт: ["дрель-шуруповерт", "дрель шуруповерт"],

  // Оргтехника (категория жюри хакатона)
  принтер: ["мфу", "печатающее устройство", "printer"],
  картридж: ["тонер", "расходник", "cartridge"],
  мфу: ["принтер", "многофункциональное устройство"],
  сканер: ["scanner"],
  копир: ["копировальный аппарат", "copier"],
  бумага: ["paper", "офисная бумага"],
  степлер: ["stapler"],
  степлеры: ["степлер"],
  скрепки: ["paperclip"],
  папка: ["folder"],
  органайзер: ["organizer"],
  калькулятор: ["calculator"],
  ламинатор: ["laminator"],
  ламинирование: ["laminate"],
  термопринтер: ["принтер этикеток", "label printer"],
  этикетка: ["лейбл", "label", "стикер"],

  // Шины (категория жюри хакатона)
  шины: ["шина", "покрышка", "покрышки", "tire", "tyre"],
  колеса: ["колесо", "диск", "диски"],
  "летние шины": ["летняя резина", "summer tire"],
  "зимние шины": ["зимняя резина", "winter tire"],
  "шипованные шины": ["шиповка", "шипы"],
  липучка: ["нешипованные шины", "frictional"],
  диски: ["литые диски", "штампованные диски", "wheels"],

  // Одежда (категория жюри хакатона)
  футболка: ["майка", "tshirt", "t-shirt"],
  джинсы: ["jeans", "jean"],
  куртка: ["jacket", "ветровка"],
  пуховик: ["puffer", "down jacket"],
  кроссовки: ["sneakers", "sneaker"],
  ботинки: ["boots", "ботинок"],
  туфли: ["shoes"],
  платье: ["dress"],
  юбка: ["skirt"],
  рубашка: ["shirt", "сорочка"],
  свитер: ["jumper", "пуловер"],
  худи: ["hoodie", "толстовка"],
  спортивный: ["sport", "тренировочный"],
  размер: ["size", "р-р"],
  мужской: ["men", "male"],
  женский: ["women", "female"],
  детский: ["kids", "детская"],
};

export const TYPO_OVERRIDES = {
  // Электроника
  айфон: "iphone",
  айфоны: "iphone",
  айфона: "iphone",
  макбук: "macbook",
  макбуки: "macbook",
  макбука: "macbook",
  макбуков: "macbook",
  аир: "air",
  эйр: "air",
  спинер: "спиннер",
  noutbuk: "ноутбук",
  naushniki: "наушники",
  nozhi: "ножи",
  kuhni: "кухни",
  kuhnya: "кухня",

  // Оргтехника
  printer: "принтер",
  принтер: "принтер",
  принтр: "принтер",
  принтор: "принтер",
  termoprinter: "термопринтер",
  etiketok: "этикеток",
  картдридж: "картридж",
  картрид: "картридж",
  картриж: "картридж",
  тонор: "тонер",
  ксерокс: "копир",
  сканнер: "сканер",
  скрепка: "скрепки",
  степлр: "степлер",

  // Шины
  шиныа: "шины",
  шинв: "шины",
  шиа: "шина",
  покрышк: "покрышка",
  пакрышка: "покрышка",
  резина: "шины",
  колесо: "колесо",
  калёса: "колеса",
  калеса: "колеса",
  диск: "диск",
  дисков: "диски",
  диски: "диски",
  лестние: "летние",
  зимине: "зимние",
  шипованые: "шипованные",
  шепованные: "шипованные",
  лепучка: "липучка",

  // Одежда
  футбока: "футболка",
  футбалка: "футболка",
  футбол: "футболка",
  джинзы: "джинсы",
  джинсв: "джинсы",
  куртак: "куртка",
  куртока: "куртка",
  кросовки: "кроссовки",
  кросовка: "кроссовки",
  крассовки: "кроссовки",
  батинки: "ботинки",
  ботниник: "ботинок",
  плате: "платье",
  плате: "платье",
  юпка: "юбка",
  рубаха: "рубашка",
  свитор: "свитер",
  свитар: "свитер",
  худа: "худи",
  худия: "худи",
  размр: "размер",
  размор: "размер",
  мужц: "мужской",
  жен: "женский",
};

export const DOMAIN_LEXICON = new Set([
  "gb",
  "tb",
  "mb",
  "mah",
  "вт",
  "мм",
  "см",
  "м",
  "л",
  "шт",
  "inch",
  "дюйм",
  "ssd",
  "hdd",
  "usb",
  "type-c",
  "bluetooth",
  "wifi",
  "ethernet",
]);

export const KNOWN_LATIN_BRANDS = new Set([
  "acer",
  "apple",
  "asus",
  "bosch",
  "canon",
  "dell",
  "epson",
  "hp",
  "huawei",
  "lenovo",
  "logitech",
  "makita",
  "macbook",
  "msi",
  "philips",
  "iphone",
  "radiohead",
  "samsung",
  "sony",
  "xiaomi",
  "xprinter",
]);

export const TOKEN_RE = /[a-zA-Zа-яА-ЯёЁ0-9\-+./]+/g;
