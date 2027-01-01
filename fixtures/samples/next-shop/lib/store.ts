export const products = [
  { id: 1, name: "Rice", category: "food", price: 4 },
  { id: 2, name: "Tea", category: "drinks", price: 3 },
];

export const orders: {
  id: number;
  customer: string;
  productId: number;
  quantity: number;
  status: string;
}[] = [];
