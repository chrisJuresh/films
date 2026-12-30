<script>
  import FilmPage from '$lib/components/film/FilmPage.svelte';
  let { data } = $props();
</script>

{#key data.film.id_tspdt}<FilmPage {data} />{/key}
