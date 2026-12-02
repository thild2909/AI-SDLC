// Laravel Blog — vanilla JS, served as-is from /js/app.js (no bundler).
document.addEventListener('submit', (event) => {
    const form = event.target;
    if (form instanceof HTMLFormElement && form.querySelector('input[name="_method"][value="DELETE"]')) {
        if (!window.confirm('Are you sure?')) {
            event.preventDefault();
        }
    }
});

// Responsive navigation: the hamburger toggles the menu; Escape closes it and returns focus to the button.
const navToggle = document.querySelector('.nav-toggle');
const navMenu = navToggle ? document.getElementById(navToggle.getAttribute('aria-controls')) : null;

function setMenuOpen(open) {
    navToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    navToggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    navMenu.classList.toggle('is-open', open);
}

if (navToggle && navMenu) {
    navToggle.addEventListener('click', () => {
        setMenuOpen(navToggle.getAttribute('aria-expanded') !== 'true');
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && navToggle.getAttribute('aria-expanded') === 'true') {
            setMenuOpen(false);
            navToggle.focus();
        }
    });
}

// Dark mode ("class" strategy): the inline script in <head> applied the initial theme; the toggle persists it.
const themeToggle = document.querySelector('.theme-toggle');

function applyTheme(dark) {
    document.documentElement.classList.toggle('dark', dark);
    if (themeToggle) {
        themeToggle.setAttribute('aria-pressed', dark ? 'true' : 'false');
    }
}

if (themeToggle) {
    applyTheme(document.documentElement.classList.contains('dark'));
    themeToggle.addEventListener('click', () => {
        const dark = !document.documentElement.classList.contains('dark');
        applyTheme(dark);
        try {
            localStorage.setItem('theme', dark ? 'dark' : 'light');
        } catch (e) {
            // storage unavailable: the choice lasts for this page only
        }
    });
}
