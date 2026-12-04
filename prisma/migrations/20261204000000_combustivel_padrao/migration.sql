-- Preço do combustível padrão do motorista (R$/litro), configurado no perfil.
-- Pré-preenche a calculadora do orçamento. Opcional: NULL = não configurado.
ALTER TABLE "drivers" ADD COLUMN "combustivel_preco" DECIMAL(8,2);

ALTER TABLE "drivers" ADD CONSTRAINT "drivers_combustivel_preco_check"
  CHECK ("combustivel_preco" IS NULL OR ("combustivel_preco" > 0 AND "combustivel_preco" <= 100));
