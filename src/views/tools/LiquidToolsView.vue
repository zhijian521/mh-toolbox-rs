<script setup lang="ts">
import { provide } from 'vue';
import { RouterView } from 'vue-router';
import { glassLedger } from '../../components/glass-ledger';
import { GlassButton, GlassCard } from '../../components/liquid-glass';

async function reloadRoster() {
    const { loadLiquidRoster } = await import('../../liquid-ledger-data');
    await loadLiquidRoster();
}

provide(glassLedger, {
    card: GlassCard,
    button: GlassButton,
    overlayClass: 'liquid-ledger liquid-tools',
});
</script>

<template>
    <RouterView v-slot="{ Component, route }">
        <component :is="Component" v-bind="route.name === 'tool-growth' ? { reloadRoster } : {}" />
    </RouterView>
</template>

<style src="./liquid-tools.css"></style>
