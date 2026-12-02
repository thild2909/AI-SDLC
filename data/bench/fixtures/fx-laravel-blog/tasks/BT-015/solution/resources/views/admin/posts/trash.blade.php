<?php $__extends = 'layouts.admin'; $title = 'Trash'; ?>
<h1>Trash</h1>
<?php if (count($posts) === 0): ?>
    <p class="muted">The trash is empty.</p>
<?php else: ?>
    <table class="table">
        <thead>
        <tr><th scope="col">Title</th><th scope="col">Deleted</th><th scope="col">Actions</th></tr>
        </thead>
        <tbody>
        <?php foreach ($posts as $post): ?>
            <tr>
                <td><?= e($post->title) ?></td>
                <td><?= e(substr((string) $post->deleted_at, 0, 16)) ?></td>
                <td>
                    <?= component('button', ['action' => '/admin/posts/' . $post->id . '/restore', 'label' => 'Restore']) ?>
                    <?= component('button', ['action' => '/admin/posts/' . $post->id, 'method' => 'DELETE', 'label' => 'Delete permanently', 'variant' => 'danger']) ?>
                </td>
            </tr>
        <?php endforeach; ?>
        </tbody>
    </table>
<?php endif; ?>
<?= component('pagination', ['paginator' => $posts]) ?>
