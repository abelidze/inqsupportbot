const language = (navigator.languages || [navigator.language]).map(value => value.split('-')[0].toLowerCase()).find(value => ['en', 'ru'].includes(value)) || 'en';
if (language === 'ru') {
    document.documentElement.lang = 'ru';
    document.title = document.querySelector('h1').textContent = 'Завершите подключение Rust+';
    document.querySelector('p').textContent = 'Вернитесь на вкладку бота и подтвердите свой аккаунт Steam.';
}
