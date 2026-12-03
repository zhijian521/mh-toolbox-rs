<script setup lang="ts">
import GlassInput from '../../components/liquid-glass/GlassInput.vue';

defineOptions({ inheritAttrs: false });
defineProps<{ glass?: boolean }>();
const value = defineModel<string>({ required: true });
</script>

<template>
    <GlassInput v-if="glass">
        <input v-model="value" v-bind="$attrs" />
    </GlassInput>
    <input v-else v-model="value" class="field" v-bind="$attrs" />
</template>

<style scoped>
input {
    min-width: 0;
    width: 100%;
}
</style>
