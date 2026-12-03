<script setup lang="ts">
import { computed } from 'vue';
import GlassInput from '../../components/liquid-glass/GlassInput.vue';

defineOptions({ inheritAttrs: false });
const props = defineProps<{
    glass?: boolean;
    autocomplete?: string;
    type?: 'text' | 'password';
    minlength?: number;
    maxlength?: number;
    required?: boolean;
    disabled?: boolean;
    readonly?: boolean;
}>();
const value = defineModel<string>({ required: true });
const inputProps = computed(() => ({
    autocomplete: props.autocomplete,
    type: props.type,
    minlength: props.minlength,
    maxlength: props.maxlength,
    required: props.required,
    disabled: props.disabled,
    readonly: props.readonly,
}));
</script>

<template>
    <GlassInput v-if="glass">
        <input v-model="value" v-bind="{ ...$attrs, ...inputProps }" />
    </GlassInput>
    <input v-else v-model="value" class="field" v-bind="{ ...$attrs, ...inputProps }" />
</template>

<style scoped>
input {
    min-width: 0;
    width: 100%;
}
</style>
