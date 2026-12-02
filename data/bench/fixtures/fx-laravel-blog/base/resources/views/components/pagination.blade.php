<?php /** @var App\Database\Paginator $paginator */ ?>
<?php if ($paginator->lastPage() > 1): ?>
    <nav class="pagination" aria-label="Pagination">
        <?php if ($paginator->previousPageUrl() !== null): ?>
            <a rel="prev" href="<?= e($paginator->previousPageUrl()) ?>">Previous</a>
        <?php endif; ?>
        <span>Page <?= e($paginator->currentPage) ?> of <?= e($paginator->lastPage()) ?></span>
        <?php if ($paginator->nextPageUrl() !== null): ?>
            <a rel="next" href="<?= e($paginator->nextPageUrl()) ?>">Next</a>
        <?php endif; ?>
    </nav>
<?php endif; ?>
