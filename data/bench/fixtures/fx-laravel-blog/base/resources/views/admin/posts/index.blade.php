<?php $__extends = 'layouts.admin'; $title = 'Posts'; ?>
<h1>Posts</h1>
<table class="table">
    <thead>
    <tr><th scope="col">Title</th><th scope="col">Status</th><th scope="col">Created</th></tr>
    </thead>
    <tbody>
    <?php foreach ($posts as $post): ?>
        <tr>
            <td><a href="<?= e($post->url()) ?>"><?= e($post->title) ?></a></td>
            <td><?= e($post->isPublished() ? 'Published' : 'Draft') ?></td>
            <td><?= e(substr((string) $post->created_at, 0, 10)) ?></td>
        </tr>
    <?php endforeach; ?>
    </tbody>
</table>
<?= component('pagination', ['paginator' => $posts]) ?>
