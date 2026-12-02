// Laravel Blog — vanilla JS, served as-is from /js/app.js (no bundler).
document.addEventListener('submit', (event) => {
    const form = event.target;
    if (form instanceof HTMLFormElement && form.querySelector('input[name="_method"][value="DELETE"]')) {
        if (!window.confirm('Are you sure?')) {
            event.preventDefault();
        }
    }
});
