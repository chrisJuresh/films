<script>
  import { page } from '$app/stores';
  import Icon from '$lib/components/Icon.svelte';
  let missing = $derived($page.status === 404);
</script>

<svelte:head><title>{missing ? 'Not found' : 'Something went wrong'} · Film Index</title></svelte:head>

<div class="empty-state">
  <Icon name={missing ? 'film' : 'alert'} size={34} />
  <h2>{missing ? 'There’s nothing here' : 'Something went wrong'}</h2>
  <p>{missing ? ($page.error?.message === 'Not Found' ? 'That page doesn’t exist, or it has moved.' : $page.error?.message) : 'The server couldn’t load this page. Trying again often helps.'}</p>
  {#if missing}<a class="btn primary" href="/">See all films</a>
  {:else}<button class="btn primary" onclick={() => location.reload()}>Try again</button>{/if}
</div>
